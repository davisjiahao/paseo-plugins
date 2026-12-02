import { useCallback, useEffect, useMemo, useState } from "react"; // 引入 React 状态、记忆化与副作用钩子
import { Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native"; // 引入纯 React Native 组件与视口尺寸钩子（无 DOM lib）
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 认证管理面 RPC 钩子
import { Icon, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 图标与吐司提示组件
import {
  skillsListRpc,
  skillsReadDocRpc,
  skillsSaveDocRpc,
  skillsToggleLinkRpc,
} from "../../../shared/rpc"; // 引入 T0 冻结的 4 条 Skills RPC 契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 Tab 统一属性契约
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  isCompactViewport,
  resolveThemeToneColor,
} from "../../shell/tokens"; // 引入共享设计 Token、紧凑视口判断与语义色解析器
import {
  type AgyReadonlyClientView,
  CLIENT_SKILL_CLI_TARGETS,
  type ClientSkillCliTargetId,
  type ClientSkillLinkState,
  skillsAgyReadonlyClientRpc,
  skillsRepairLinkClientRpc,
} from "./rpc"; // 引入 M3 客户端扩展 RPC 声明
import { SkillDocEditorModal } from "./SkillDocEditorModal"; // 引入 SKILL.md 在线编辑器弹窗
import {
  SKILL_FILTER_OPTIONS,
  computeSkillFilterCounts,
  createInitialExpandedSkillSlugs,
  filterSkills,
  getClientSkillStateMeta,
  isSkillMatrixExpanded,
  summarizeSkillLinks,
  toggleSkillMatrixExpanded,
  type SkillFilterMode,
  type SkillRowItem,
} from "./skills-tab-helpers"; // 引入 Skills 搜索筛选、摘要计数、默认折叠与中文状态映射纯逻辑辅助函数

// 改动原因：升级 M3 SkillsTab 体验（T05a）：接入 tokens.ts 统一样式、移除重复刷新按钮挂接 registerRefresh、新增关键词搜索与三态筛选胶囊、每张 Skill 卡片默认折叠 5-CLI 矩阵并展示紧凑摘要与警示徽标；影响范围：client/tabs/skills/

const CLI_LABELS: Record<ClientSkillCliTargetId, string> = { // 5 CLI 展示名映射
  agy: "AGY (~/.gemini/skills)",
  codex: "Codex",
  claude: "Claude",
  pi: "Pi",
  opencode: "OpenCode",
};

const styles = StyleSheet.create({ // Skills Tab 专用纯 RN 样式表（全量采用 tokens.ts，零静态 hex）
  panel: {
    borderRadius: PCC_RADIUS.card, // 统一外层卡片圆角 12
    borderWidth: 1,
    padding: PCC_SPACING.lg, // 统一卡片内边距 16
    gap: PCC_SPACING.md, // 统一区块间距 12
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
    flexShrink: 1, // 窄视口允许标题自动折行
  },
  title: {
    fontSize: PCC_FONT_SIZE.section, // 统一区块标题字号
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  subtitle: {
    fontSize: PCC_FONT_SIZE.body, // 统一正文字号
  },
  caption: {
    fontSize: PCC_FONT_SIZE.caption, // 统一次要说明字号
  },
  toolbar: { // 顶部搜索与三态筛选胶囊工具条
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  searchInput: { // 关键词搜索输入框
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 6,
    fontSize: PCC_FONT_SIZE.body,
    minWidth: 200,
    flexGrow: 1,
  },
  filterRow: { // 状态筛选胶囊容器
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
  },
  filterPill: { // 三态筛选胶囊按钮
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.xs,
    borderRadius: PCC_RADIUS.badge,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 5,
  },
  filterPillText: { // 筛选胶囊文字
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  alertBox: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.xs,
  },
  alertTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  alertText: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  readonlyCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: 6,
  },
  skillCard: { // 单技能卡片容器
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  skillSummaryRow: { // 默认折叠的单行紧凑摘要行
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  skillSummaryLeft: { // 左侧名称、链接计数与冲突徽标区
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flex: 1,
  },
  matrixContainer: { // 展开后的说明与 5-CLI 矩阵包裹区
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.xs,
  },
  matrixGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  cliCell: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
    gap: 6,
    minWidth: 165,
    flexGrow: 1,
  },
  cliHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  cliLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  badge: {
    borderRadius: PCC_RADIUS.badge,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 2,
  },
  badgeText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  pathText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontFamily: "monospace",
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.xs,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  buttonText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export function SkillsTab({ theme, registerRefresh }: ClientTabProps) { // M3 Skills 主面板组件（接入统一刷新注册回调）
  const { width: windowWidth } = useWindowDimensions(); // 监听窗口宽度响应紧凑断点
  const isCompact = isCompactViewport(undefined, windowWidth); // 统一复用 tokens.ts 窄视口判断
  const toast = useToast(); // 宿主吐司提示
  const listSkills = useRpc(skillsListRpc); // 扫描权威源与 5-CLI 软链矩阵
  const toggleLink = useRpc(skillsToggleLinkRpc); // 启停单个软链
  const repairLink = useRpc(skillsRepairLinkClientRpc); // 显式修复断链或漂移
  const fetchAgyReadonly = useRpc(skillsAgyReadonlyClientRpc); // 只读拉取 AGY 扩展路径与 skills.json
  const readDoc = useRpc(skillsReadDocRpc); // 读取 SKILL.md
  const saveDoc = useRpc(skillsSaveDocRpc); // 保存 SKILL.md

  const [authorityDir, setAuthorityDir] = useState<string>("~/.agents/skills"); // 当前权威源目录路径
  const [skills, setSkills] = useState<SkillRowItem[]>([]); // 扫描到的技能列表
  const [agyReadonly, setAgyReadonly] = useState<AgyReadonlyClientView | null>(null); // AGY 只读多路径摘要
  const [loading, setLoading] = useState(false); // 扫描中标记
  const [busyKey, setBusyKey] = useState<string | null>(null); // 当前进行中的单元操作键
  const [actionAlert, setActionAlert] = useState<string | null>(null); // 最近一次冲突拒绝或错误横幅
  const [searchQuery, setSearchQuery] = useState(""); // 顶部关键词搜索词（按技能名/描述/目录过滤）
  const [filterMode, setFilterMode] = useState<SkillFilterMode>("all"); // 顶部三态筛选胶囊（全部/已链接/异常或冲突）
  const [expandedSlugs, setExpandedSlugs] = useState<ReadonlySet<string>>(() => createInitialExpandedSkillSlugs()); // 默认折叠所有技能的 5-CLI 软链矩阵

  // SKILL.md 编辑器弹窗状态
  const [editorSlug, setEditorSlug] = useState<string | null>(null); // 正在编辑的技能 slug
  const [editorName, setEditorName] = useState(""); // 初始 name
  const [editorDesc, setEditorDesc] = useState(""); // 初始 description
  const [editorBody, setEditorBody] = useState(""); // 初始 body
  const [editorLoading, setEditorLoading] = useState(false); // 读取文档中
  const [editorSaving, setEditorSaving] = useState(false); // 保存文档中
  const [editorError, setEditorError] = useState<string | null>(null); // 编辑器错误文案

  const refreshSkills = useCallback(async () => { // 并行只读刷新 5-CLI 矩阵与 AGY 扩展路径摘要
    setLoading(true);
    try {
      const [listRes, agyRes] = await Promise.all([listSkills({}), fetchAgyReadonly({})]);
      setAuthorityDir(listRes.authorityDir); // 更新权威源目录路径
      setSkills(listRes.skills); // 更新技能列表
      setAgyReadonly(agyRes); // 更新 AGY 只读展示数据
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "扫描 Skills 软链矩阵失败");
    } finally {
      setLoading(false);
    }
  }, [fetchAgyReadonly, listSkills, toast]);

  useEffect(() => { // 首次进入 Skills Tab 时执行只读扫描
    void refreshSkills();
  }, [refreshSkills]);

  useEffect(() => { // 向壳层统一刷新按钮注册 Skills 只读加载器
    return registerRefresh?.(refreshSkills);
  }, [refreshSkills, registerRefresh]);

  const handleToggle = useCallback( // 执行单个 CLI 的软链启用或禁用
    async (slug: string, targetId: ClientSkillCliTargetId, enabled: boolean) => {
      const key = `${slug}:${targetId}`; // 单元并发防抖键
      setBusyKey(key);
      setActionAlert(null);
      try {
        const res = await toggleLink({ slug, targetId, enabled }); // 调用排他软链 RPC
        if (res.ok) {
          toast.show(`${slug} (${targetId}) 已更新为 ${res.state}`, { variant: "success" });
          await refreshSkills(); // 刷新矩阵状态
        } else {
          const msg = `[${res.code}] ${res.message}`; // 透出精确冲突类型与冲突路径
          setActionAlert(msg);
          toast.error(msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "软链操作失败";
        setActionAlert(msg);
        toast.error(msg);
      } finally {
        setBusyKey(null);
      }
    },
    [refreshSkills, toast, toggleLink],
  );

  const handleRepair = useCallback( // 执行断链或漂移软链的显式修复
    async (slug: string, targetId: ClientSkillCliTargetId) => {
      const key = `${slug}:${targetId}`;
      setBusyKey(key);
      setActionAlert(null);
      try {
        const res = await repairLink({ slug, targetId }); // 调用显式修复 RPC
        if (res.ok) {
          toast.show(`${slug} (${targetId}) 软链已修复并指向权威源`, { variant: "success" });
          await refreshSkills();
        } else {
          const msg = `[${res.code}] ${res.message}`;
          setActionAlert(msg);
          toast.error(msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "修复软链失败";
        setActionAlert(msg);
        toast.error(msg);
      } finally {
        setBusyKey(null);
      }
    },
    [refreshSkills, repairLink, toast],
  );

  const openDocEditor = useCallback( // 打开指定技能的 SKILL.md 在线编辑器
    async (skill: SkillRowItem) => {
      setEditorSlug(skill.slug);
      setEditorName(skill.name);
      setEditorDesc(skill.description ?? "");
      setEditorBody("");
      setEditorError(null);
      setEditorLoading(true);
      try {
        const res = await readDoc({ slug: skill.slug }); // 只读拉取 SKILL.md
        if (res.ok) {
          setEditorBody(res.body); // 填充剥离 front matter 后的正文
        } else {
          setEditorError(`[${res.code}] ${res.message}`);
        }
      } catch (err) {
        setEditorError(err instanceof Error ? err.message : "读取 SKILL.md 失败");
      } finally {
        setEditorLoading(false);
      }
    },
    [readDoc],
  );

  const handleSaveDoc = useCallback( // 校验并原子保存 SKILL.md（失败时保留草稿输入）
    async (draft: { slug: string; body: string; name?: string; description?: string }) => {
      setEditorSaving(true);
      setEditorError(null);
      try {
        const res = await saveDoc(draft); // 调用服务端 front matter 校验与原子保存
        if (res.ok) {
          toast.show(`已保存 ${draft.slug}/SKILL.md`, { variant: "success" });
          setEditorSlug(null); // 仅在保存成功时关闭弹窗
          await refreshSkills(); // 刷新最新元数据展示
        } else {
          setEditorError(`[${res.code}] ${res.message}`); // 失败保留弹窗与非敏感草稿输入
        }
      } catch (err) {
        setEditorError(err instanceof Error ? err.message : "保存 SKILL.md 失败");
      } finally {
        setEditorSaving(false);
      }
    },
    [refreshSkills, saveDoc, toast],
  );

  const filterCounts = useMemo(() => computeSkillFilterCounts(skills), [skills]); // 统计各筛选胶囊对应技能数量
  const filteredSkills = useMemo( // 按关键词与三态筛选胶囊即时过滤技能列表
    () => filterSkills(skills, { query: searchQuery, filter: filterMode }),
    [filterMode, searchQuery, skills],
  );

  return (
    <View
      testID="pcc-tab-panel-skills"
      style={[
        styles.panel,
        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
      ]}
    >
      {/* 1. 顶部标题栏（移除内部重复刷新按钮，统一由顶栏 registerRefresh 驱动） */}
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Icon name="Sparkles" size={18} color={theme.colors.accent} />
          <View>
            <Text style={[styles.title, { color: theme.colors.foreground }]}>
              Skills 5-CLI 软链治理矩阵（共 {skills.length} 项）
            </Text>
            <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
              权威源：{authorityDir} · 实体目录/普通文件严格零覆写保护{loading ? " · 正在扫描..." : ""}
            </Text>
          </View>
        </View>
      </View>

      {/* 1.5 顶部关键词搜索框与三态筛选胶囊 */}
      <View style={styles.toolbar}>
        <TextInput // 关键词搜索框（按名称/描述/目录路径过滤，不区分大小写）
          testID="pcc-skills-search-input"
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder="搜索技能名、描述或目录..."
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[
            styles.searchInput,
            {
              minWidth: isCompact ? "100%" : 200,
              borderColor: theme.colors.border,
              color: theme.colors.foreground,
              backgroundColor: theme.colors.surface0,
            },
          ]}
        />

        <View style={styles.filterRow}>
          {SKILL_FILTER_OPTIONS.map((opt) => { // 渲染全部 / 已链接 / 异常/冲突 三态胶囊
            const active = filterMode === opt.id;
            return (
              <Pressable
                key={opt.id}
                testID={`pcc-skills-filter-${opt.id}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setFilterMode(opt.id)}
                style={[
                  styles.filterPill,
                  {
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.filterPillText,
                    { color: active ? theme.colors.accent : theme.colors.foregroundMuted },
                  ]}
                >
                  {opt.label} ({filterCounts[opt.id]})
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* 2. 冲突拒绝或操作异常告警横幅 */}
      {actionAlert && (
        <View
          testID="pcc-skills-error-banner"
          accessibilityRole="alert"
          style={[
            styles.alertBox,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Text style={[styles.alertTitle, { color: theme.colors.statusDanger }]}>
            软链操作已拦截
          </Text>
          <Text style={[styles.alertText, { color: theme.colors.foreground }]}>{actionAlert}</Text>
        </View>
      )}

      {/* 3. AGY 多技能目录与声明式 skills.json 只读状态卡 */}
      {agyReadonly && (
        <View
          testID="pcc-skills-agy-readonly-card"
          style={[
            styles.readonlyCard,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
          ]}
        >
          <Text style={[styles.alertTitle, { color: theme.colors.foreground }]}>
            AGY 路径边界（主软链固定：{agyReadonly.primaryDir}）
          </Text>
          <Text style={[styles.alertText, { color: theme.colors.foregroundMuted }]}>
            skills.json（只读）：{agyReadonly.skillsJson.summary}
          </Text>
          {agyReadonly.extraDirs.map((extra) => (
            <Text
              key={extra.dirPath}
              style={[styles.alertText, { color: theme.colors.foregroundMuted }]}
            >
              只读目录 {extra.dirPath}：{extra.exists ? `发现 ${extra.entries.length} 项（冲突项 ${extra.entries.filter((e) => e.state === "conflict_dir" || e.state === "conflict_file" || e.conflictsWithPrimary).length}）` : "未发现"}
            </Text>
          ))}
        </View>
      )}

      {/* 4. 权威源技能列表（默认折叠 5-CLI 矩阵，点击展开详情） */}
      {skills.length === 0 && !loading ? (
        <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
          权威目录 {authorityDir} 下暂未发现包含 SKILL.md 的技能。
        </Text>
      ) : filteredSkills.length === 0 ? (
        <View style={[styles.readonlyCard, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
          <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
            没有符合当前搜索或筛选条件的技能。
          </Text>
          <View style={styles.actionRow}>
            <Pressable
              testID="pcc-skills-reset-filter-btn"
              accessibilityRole="button"
              onPress={() => {
                setSearchQuery(""); // 清空搜索关键词
                setFilterMode("all"); // 重置为全部视图
              }}
              style={[styles.button, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
            >
              <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>重置筛选</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        filteredSkills.map((skill) => {
          const summary = summarizeSkillLinks(skill); // 汇总该技能的已链接 CLI 数与冲突/断链警示数
          const isExpanded = isSkillMatrixExpanded(expandedSlugs, skill.slug); // 默认折叠，仅主动点击后展开 5-CLI 矩阵
          const ratioColor =
            summary.linkedCount > 0 ? theme.colors.statusSuccess : theme.colors.foregroundMuted; // 已链接计数徽标语义色

          return (
            <View
              key={skill.slug}
              testID={`pcc-skill-row-${skill.slug}`}
              style={[
                styles.skillCard,
                {
                  borderColor: summary.issueCount > 0 ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              {/* 默认展示单行紧凑摘要：名称 + N/5 已链接 + 冲突/断链警示徽标 + 展开详情 + 编辑 SKILL.md */}
              <View style={styles.skillSummaryRow}>
                <Pressable
                  testID={`pcc-skill-toggle-expand-${skill.slug}`}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: isExpanded }}
                  onPress={() => {
                    setExpandedSlugs((prev) => toggleSkillMatrixExpanded(prev, skill.slug)); // 切换该技能 5-CLI 矩阵展开态
                  }}
                  style={styles.skillSummaryLeft}
                >
                  <Icon
                    name={isExpanded ? "ChevronDown" : "ChevronRight"}
                    size={15}
                    color={theme.colors.foregroundMuted}
                  />
                  <Text style={[styles.cliLabel, { color: theme.colors.foreground }]}>
                    {skill.name}（{skill.slug}）
                  </Text>
                  <View
                    testID={`pcc-skill-summary-badge-${skill.slug}`}
                    style={[styles.badge, { borderColor: ratioColor, backgroundColor: theme.colors.surface1 }]}
                  >
                    <Text style={[styles.badgeText, { color: ratioColor }]}>
                      {summary.linkedRatioLabel}
                    </Text>
                  </View>
                  {summary.conflictCount > 0 && (
                    <View
                      testID={`pcc-skill-conflict-badge-${skill.slug}`}
                      style={[
                        styles.badge,
                        { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Text style={[styles.badgeText, { color: theme.colors.statusDanger }]}>
                        冲突 {summary.conflictCount}
                      </Text>
                    </View>
                  )}
                  {summary.brokenCount + summary.driftedCount > 0 && (
                    <View
                      testID={`pcc-skill-warning-badge-${skill.slug}`}
                      style={[
                        styles.badge,
                        { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Text style={[styles.badgeText, { color: theme.colors.statusWarning }]}>
                        断链/漂移 {summary.brokenCount + summary.driftedCount}
                      </Text>
                    </View>
                  )}
                </Pressable>

                <View style={styles.actionRow}>
                  <Pressable
                    testID={`pcc-skill-expand-btn-${skill.slug}`}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: isExpanded }}
                    onPress={() => {
                      setExpandedSlugs((prev) => toggleSkillMatrixExpanded(prev, skill.slug)); // 点击按钮切换 5-CLI 操作矩阵展开状态
                    }}
                    style={[
                      styles.button,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <Icon name={isExpanded ? "ChevronUp" : "ChevronDown"} size={12} color={theme.colors.foreground} />
                    <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
                      {isExpanded ? "收起详情" : "展开详情"}
                    </Text>
                  </Pressable>

                  <Pressable
                    testID={`pcc-skill-edit-${skill.slug}`}
                    accessibilityRole="button"
                    onPress={() => {
                      void openDocEditor(skill);
                    }}
                    style={[
                      styles.button,
                      { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <Icon name="Edit3" size={12} color={theme.colors.accent} />
                    <Text style={[styles.buttonText, { color: theme.colors.accent }]}>编辑 SKILL.md</Text>
                  </Pressable>
                </View>
              </View>

              {isExpanded && ( // 仅在点击展开后展示描述、路径与完整 5-CLI 操作矩阵
                <View testID={`pcc-skill-matrix-${skill.slug}`} style={styles.matrixContainer}>
                  {skill.description && (
                    <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
                      {skill.description}
                    </Text>
                  )}
                  <Text style={[styles.pathText, { color: theme.colors.foregroundMuted }]}>
                    源文件：{skill.skillFilePath}
                  </Text>

                  <View style={styles.matrixGrid}>
                    {CLIENT_SKILL_CLI_TARGETS.map((targetId) => {
                      const entry = skill.links[targetId];
                      const state: ClientSkillLinkState = entry?.state ?? "unlinked";
                      const stateMeta = getClientSkillStateMeta(state); // 复用 tokens.ts 统一中文文案与语义色
                      const tone = resolveThemeToneColor(theme, stateMeta.tone); // 映射宿主主题语义色
                      const cellKey = `${skill.slug}:${targetId}`;
                      const isBusy = busyKey === cellKey;
                      const isConflict = state === "conflict_dir" || state === "conflict_file";
                      const needsRepair = state === "broken" || state === "drifted";

                      return (
                        <View
                          key={targetId}
                          testID={`pcc-skill-cell-${skill.slug}-${targetId}`}
                          style={[
                            styles.cliCell,
                            {
                              borderColor: isConflict ? theme.colors.statusDanger : theme.colors.border,
                              backgroundColor: theme.colors.surface1,
                            },
                          ]}
                        >
                          <View style={styles.cliHeader}>
                            <Text style={[styles.cliLabel, { color: theme.colors.foreground }]}>
                              {CLI_LABELS[targetId]}
                            </Text>
                            <View style={[styles.badge, { borderColor: tone }]}>
                              <Text style={[styles.badgeText, { color: tone }]}>
                                {stateMeta.label}
                              </Text>
                            </View>
                          </View>

                          {(isConflict || needsRepair) && entry?.linkPath && (
                            <Text
                              testID={`pcc-skill-path-${skill.slug}-${targetId}`}
                              style={[
                                styles.pathText,
                                { color: isConflict ? theme.colors.statusDanger : theme.colors.foregroundMuted },
                              ]}
                            >
                              {isConflict ? `冲突路径：${entry.linkPath}` : `目标：${entry.actualTarget ?? entry.linkPath}`}
                            </Text>
                          )}

                          <View style={styles.actionRow}>
                            {state === "unlinked" && (
                              <Pressable
                                testID={`pcc-skill-enable-${skill.slug}-${targetId}`}
                                accessibilityRole="button"
                                disabled={isBusy}
                                onPress={() => {
                                  void handleToggle(skill.slug, targetId, true);
                                }}
                                style={[
                                  styles.button,
                                  { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 },
                                ]}
                              >
                                <Text style={[styles.buttonText, { color: theme.colors.accent }]}>
                                  {isBusy ? "处理中..." : "启用软链"}
                                </Text>
                              </Pressable>
                            )}

                            {state === "linked" && (
                              <Pressable
                                testID={`pcc-skill-disable-${skill.slug}-${targetId}`}
                                accessibilityRole="button"
                                disabled={isBusy}
                                onPress={() => {
                                  void handleToggle(skill.slug, targetId, false);
                                }}
                                style={[
                                  styles.button,
                                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                                ]}
                              >
                                <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
                                  {isBusy ? "处理中..." : "禁用软链"}
                                </Text>
                              </Pressable>
                            )}

                            {needsRepair && (
                              <>
                                <Pressable
                                  testID={`pcc-skill-repair-${skill.slug}-${targetId}`}
                                  accessibilityRole="button"
                                  disabled={isBusy}
                                  onPress={() => {
                                    void handleRepair(skill.slug, targetId);
                                  }}
                                  style={[
                                    styles.button,
                                    { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
                                  ]}
                                >
                                  <Text style={[styles.buttonText, { color: theme.colors.statusWarning }]}>
                                    {isBusy ? "修复中..." : "修复软链"}
                                  </Text>
                                </Pressable>
                                <Pressable
                                  testID={`pcc-skill-remove-${skill.slug}-${targetId}`}
                                  accessibilityRole="button"
                                  disabled={isBusy}
                                  onPress={() => {
                                    void handleToggle(skill.slug, targetId, false);
                                  }}
                                  style={[
                                    styles.button,
                                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                                  ]}
                                >
                                  <Text style={[styles.buttonText, { color: theme.colors.foregroundMuted }]}>
                                    移除
                                  </Text>
                                </Pressable>
                              </>
                            )}

                            {isConflict && (
                              <Pressable
                                testID={`pcc-skill-conflict-${skill.slug}-${targetId}`}
                                accessibilityRole="button"
                                disabled={isBusy}
                                onPress={() => {
                                  void handleToggle(skill.slug, targetId, true); // 点击将由服务端明确拒绝并展示冲突类型与路径，绝不覆写
                                }}
                                style={[
                                  styles.button,
                                  { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
                                ]}
                              >
                                <Icon name="ShieldAlert" size={12} color={theme.colors.statusDanger} />
                                <Text style={[styles.buttonText, { color: theme.colors.statusDanger }]}>
                                  冲突保护（不可覆写）
                                </Text>
                              </Pressable>
                            )}
                          </View>
                        </View>
                      );
                    })}
                  </View>
                </View>
              )}
            </View>
          );
        })
      )}

      {/* 5. SKILL.md 在线编辑器弹窗 */}
      <SkillDocEditorModal
        open={editorSlug !== null}
        theme={theme}
        slug={editorSlug}
        initialName={editorName}
        initialDescription={editorDesc}
        initialBody={editorBody}
        loading={editorLoading}
        saving={editorSaving}
        errorMessage={editorError}
        onSave={(draft) => {
          void handleSaveDoc(draft);
        }}
        onClose={() => {
          setEditorSlug(null); // 取消编辑直接关闭，零修改原文件
          setEditorError(null);
        }}
      />
    </View>
  );
}
