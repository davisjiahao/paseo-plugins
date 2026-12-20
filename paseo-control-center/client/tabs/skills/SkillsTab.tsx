import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、记忆化与副作用钩子
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native"; // 引入纯 React Native 布局与交互组件（无 DOM lib）
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 认证管理面 RPC 钩子
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 TextInput、Icon 与吐司组件
import {
  skillsListRpc,
  skillsReadDocRpc,
  skillsSaveDocRpc,
  skillsToggleLinkRpc,
} from "../../../shared/rpc"; // 引入 T0 冻结的 4 条 Skills RPC 契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 Tab 统一属性契约（含真实 layout）
import {
  CopyableBadge,
  EmptyState,
  IconActionButton,
  LoadingSkeleton,
  SegmentedControl,
  StatusPill,
} from "../../shell/primitives"; // 引入 T01 公共无重描边 UI 原语
import { derivePccTheme, getToneTint } from "../../shell/theme-derive"; // 引入亮/暗派生色引擎
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  isCompactViewport,
} from "../../shell/tokens"; // 引入共享设计 Token 与响应式断点判断
import {
  type AgyReadonlyClientView,
  CLIENT_SKILL_CLI_TARGETS,
  type ClientSkillCliTargetId,
  type ClientSkillLinkState,
  skillsAgyReadonlyClientRpc,
  skillsRepairLinkClientRpc,
} from "./rpc"; // 引入 M3 客户端扩展 RPC 声明
import { SkillCreateModal } from "./SkillCreateModal"; // 引入 B2b Skill 模板新建脚手架弹窗
import { SkillDocEditorModal } from "./SkillDocEditorModal"; // 引入 SKILL.md 在线编辑器弹窗
import {
  SKILL_FILTER_OPTIONS,
  SKILL_SORT_OPTIONS,
  computeSkillFilterCounts,
  createInitialExpandedSkillSlugs,
  filterSkills,
  getClientSkillStateMeta,
  isSkillMatrixExpanded,
  sortSkills,
  summarizeAgyReadonlyIssues,
  summarizeSkillLinks,
  toggleSkillMatrixExpanded,
  type SkillFilterMode,
  type SkillRowItem,
  type SkillSortMode,
} from "./skills-tab-helpers"; // 引入 Skills 搜索筛选、排序、AGY 异常摘要、默认折叠与中文状态映射纯逻辑

// 改动原因：T03b 全面升级 SkillsTab：接入真实 layout 与 derivePccTheme、宿主 TextInput、AGY 路径边界降噪为默认收起提示条（有异常自动展开）、新增排序与一键全展/全收、去套娃边框并引入柔和 5-CLI 徽标行与头部修复引导、补齐 LoadingSkeleton 与 EmptyState；影响范围：client/tabs/skills/

const CLI_LABELS: Record<ClientSkillCliTargetId, string> = { // 5 CLI 矩阵详情展示名映射
  agy: "AGY (~/.gemini/skills)",
  codex: "Codex",
  claude: "Claude",
  pi: "Pi",
  opencode: "OpenCode",
};

const CLI_SHORT_LABELS: Record<ClientSkillCliTargetId, string> = { // 折叠行紧凑 5-CLI 柔和徽标短名
  claude: "Claude",
  codex: "Codex",
  opencode: "OC",
  pi: "Pi",
  agy: "AGY",
};

const COMPACT_CLI_ORDER: readonly ClientSkillCliTargetId[] = [ // 折叠行徽标展示顺序（常用 CLI 在前，AGY 在末）
  "claude",
  "codex",
  "opencode",
  "pi",
  "agy",
];

const styles = StyleSheet.create({ // Skills Tab 专用纯 RN 样式表（零硬编码静态 hex，全量采用 tokens.ts）
  root: {
    gap: PCC_SPACING.md,
  },
  headerCard: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
    maxWidth: "100%",
    minWidth: 0,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
  },
  primaryBtnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
  },
  title: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  subtitle: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
  },
  caption: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    maxWidth: "100%",
    minWidth: 0,
  },
  toolbarRight: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
    maxWidth: "100%",
    minWidth: 0,
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: 10,
    height: 32,
    minWidth: 210,
    flexGrow: 1,
    maxWidth: 360,
  },
  searchWrapCompact: {
    minWidth: 0,
    width: "100%",
    maxWidth: "100%",
  },
  searchInput: {
    flex: 1,
    fontSize: PCC_FONT_SIZE.body,
    paddingVertical: 0,
    minWidth: 0,
  },
  sortRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingTop: 2,
    maxWidth: "100%",
    minWidth: 0,
  },
  sortChips: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flexShrink: 1,
    maxWidth: "100%",
    minWidth: 0,
  },
  sortChip: {
    height: 24,
    paddingHorizontal: 9,
    borderRadius: PCC_RADIUS.badge,
    alignItems: "center",
    justifyContent: "center",
  },
  sortChipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  agyNoticeCard: { // AGY 路径边界默认收起的柔和单行提示条
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    overflow: "hidden",
  },
  agyNoticeHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 8,
  },
  agyNoticeLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    flex: 1,
    minWidth: 0,
  },
  agyNoticeText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
    flexShrink: 1,
  },
  agyNoticeToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  agyDetailsBody: {
    paddingHorizontal: PCC_SPACING.md,
    paddingBottom: 10,
    paddingTop: PCC_SPACING.sm,
    borderTopWidth: 1,
    gap: 5,
  },
  alertBox: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  alertContent: {
    flex: 1,
    gap: 2,
    minWidth: 200,
  },
  alertTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  alertText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  listWrap: {
    gap: 8,
  },
  skillCard: { // 去套娃边框的单技能卡片容器
    position: "relative",
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    overflow: "hidden",
  },
  issueBar: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
  },
  skillCardInner: {
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
    gap: PCC_SPACING.sm,
  },
  skillCardInnerWithBar: {
    paddingLeft: 14,
  },
  skillSummaryRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  skillSummaryLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 7,
    flex: 1,
    minWidth: 180,
  },
  skillSummaryRight: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  skillNameText: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  skillSlugText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
  },
  miniCliRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
  },
  miniCliPill: {
    height: 20,
    paddingHorizontal: 6,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  miniCliText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  matrixContainer: {
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.sm,
    borderTopWidth: 1,
  },
  matrixMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  matrixGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  cliCell: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 10,
    gap: 6,
    minWidth: 175,
    flexGrow: 1,
  },
  cliCellCompact: {
    minWidth: "100%",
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
  softBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    height: 26,
    paddingHorizontal: 9,
    borderRadius: 6,
  },
  softBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export function SkillsTab({ theme, layout, registerRefresh }: ClientTabProps) { // M3 Skills 主面板组件（接入真实 layout 与统一刷新回调）
  const { width: windowWidth } = useWindowDimensions(); // 监听窗口宽度响应紧凑断点
  const isCompact = isCompactViewport(layout, windowWidth); // 接入真实宿主 layout 与视口宽度双重断点
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 派生亮/暗柔和视觉色板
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
  const [loading, setLoading] = useState(true); // 扫描中标记（首屏默认 true 以展示柔和骨架）
  const [initialLoaded, setInitialLoaded] = useState(false); // 标记首屏扫描是否已完成
  const [loadError, setLoadError] = useState<string | null>(null); // 扫描异常文案（支持错误重试横幅）
  const [busyKey, setBusyKey] = useState<string | null>(null); // 当前进行中的单元操作键
  const [actionAlert, setActionAlert] = useState<string | null>(null); // 最近一次冲突拒绝或错误横幅

  const [searchQuery, setSearchQuery] = useState(""); // 顶部关键词搜索词（按技能名/描述/目录过滤）
  const [filterMode, setFilterMode] = useState<SkillFilterMode>("all"); // 顶部三态筛选胶囊
  const [sortBy, setSortBy] = useState<SkillSortMode>("issues_first"); // 列表排序模式（默认异常优先）
  const [expandedSlugs, setExpandedSlugs] = useState<ReadonlySet<string>>(() =>
    createInitialExpandedSkillSlugs(),
  ); // 默认折叠所有技能的 5-CLI 软链矩阵（严格保护 E2E 契约）

  // AGY 提示条默认收起；若存在 AGY 冲突/异常且用户未手动收起，则自动展开高亮
  const [agyExpanded, setAgyExpanded] = useState(false);
  const agyUserToggledRef = useRef(false);

  // SKILL.md 编辑器弹窗状态（含单调读盘序号防乱序回填与读取失败保护态）
  const [editorSlug, setEditorSlug] = useState<string | null>(null);
  const [editorName, setEditorName] = useState("");
  const [editorDesc, setEditorDesc] = useState("");
  const [editorBody, setEditorBody] = useState("");
  const [editorLoading, setEditorLoading] = useState(false);
  const [editorLoadFailed, setEditorLoadFailed] = useState(false);
  const [editorSaving, setEditorSaving] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const docReadSeqRef = useRef(0);
  const [createModalOpen, setCreateModalOpen] = useState(false); // B2b 新建 Skill 弹窗开关

  useEffect(() => { // 卸载时推进读盘代际，作废在途 SKILL.md 读取回包
    return () => {
      docReadSeqRef.current += 1;
    };
  }, []);

  const refreshSkills = useCallback(async () => { // 并行只读刷新 5-CLI 矩阵与 AGY 扩展路径摘要
    setLoading(true);
    setLoadError(null);
    try {
      const [listRes, agyRes] = await Promise.all([listSkills({}), fetchAgyReadonly({})]);
      setAuthorityDir(listRes.authorityDir);
      setSkills(listRes.skills);
      setAgyReadonly(agyRes);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "扫描 Skills 软链矩阵失败";
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
      setInitialLoaded(true);
    }
  }, [fetchAgyReadonly, listSkills, toast]);

  useEffect(() => { // 首次进入 Skills Tab 时执行只读扫描
    void refreshSkills();
  }, [refreshSkills]);

  useEffect(() => { // 向壳层统一刷新按钮注册 Skills 只读加载器
    return registerRefresh?.(refreshSkills);
  }, [refreshSkills, registerRefresh]);

  const agyIssueSummary = useMemo(
    () => summarizeAgyReadonlyIssues(agyReadonly),
    [agyReadonly],
  );

  useEffect(() => { // 当检测到 AGY 冲突/异常且用户尚未手动折叠时自动展开提示条
    if (agyIssueSummary.hasIssue && !agyUserToggledRef.current) {
      setAgyExpanded(true);
    }
  }, [agyIssueSummary.hasIssue]);

  const handleToggle = useCallback( // 执行单个 CLI 的软链启用或禁用
    async (slug: string, targetId: ClientSkillCliTargetId, enabled: boolean) => {
      const key = `${slug}:${targetId}`;
      setBusyKey(key);
      setActionAlert(null);
      try {
        const res = await toggleLink({ slug, targetId, enabled });
        if (res.ok) {
          toast.show(`${slug} (${targetId}) 已更新为 ${res.state}`, { variant: "success" });
          await refreshSkills();
        } else {
          const msg = `[${res.code}] ${res.message}`;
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

  const handleRepair = useCallback( // 执行单条断链或漂移软链的显式修复
    async (slug: string, targetId: ClientSkillCliTargetId) => {
      const key = `${slug}:${targetId}`;
      setBusyKey(key);
      setActionAlert(null);
      try {
        const res = await repairLink({ slug, targetId });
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

  const handleQuickRepairSkill = useCallback( // 卡片头部快捷修复：顺次修复该技能全部断链/漂移目标并刷新
    async (skill: SkillRowItem) => {
      const repairableTargets = CLIENT_SKILL_CLI_TARGETS.filter((targetId) => {
        const st = skill.links[targetId]?.state;
        return st === "broken" || st === "drifted";
      });
      if (repairableTargets.length === 0) {
        setExpandedSlugs((prev) => {
          const next = new Set(prev);
          next.add(skill.slug);
          return next;
        });
        return;
      }

      const key = `${skill.slug}:quick-repair`;
      setBusyKey(key);
      setActionAlert(null);
      let repairedCount = 0;
      const errors: string[] = [];

      try {
        for (const targetId of repairableTargets) {
          const res = await repairLink({ slug: skill.slug, targetId });
          if (res.ok) {
            repairedCount += 1;
          } else {
            errors.push(`${targetId}: [${res.code}] ${res.message}`);
          }
        }
        if (repairedCount > 0) {
          toast.show(`已修复 ${skill.slug} 的 ${repairedCount} 条断链/漂移软链`, {
            variant: errors.length === 0 ? "success" : "warning",
          });
        }
        if (errors.length > 0) {
          const msg = errors.join("；");
          setActionAlert(msg);
          toast.error(msg);
          setExpandedSlugs((prev) => {
            const next = new Set(prev);
            next.add(skill.slug);
            return next;
          });
        }
        await refreshSkills();
      } catch (err) {
        const msg = err instanceof Error ? err.message : "快速修复软链失败";
        setActionAlert(msg);
        toast.error(msg);
      } finally {
        setBusyKey(null);
      }
    },
    [refreshSkills, repairLink, toast],
  );

  const openDocEditor = useCallback( // 打开指定技能的 SKILL.md 在线编辑器（带单调代际守卫丢弃慢返回旧回包）
    async (skill: SkillRowItem) => {
      const reqSeq = ++docReadSeqRef.current;
      setEditorSlug(skill.slug);
      setEditorName(skill.name);
      setEditorDesc(skill.description ?? "");
      setEditorBody("");
      setEditorError(null);
      setEditorLoadFailed(false);
      setEditorLoading(true);
      try {
        const res = await readDoc({ slug: skill.slug });
        if (docReadSeqRef.current !== reqSeq) return;
        if (res.ok) {
          setEditorBody(res.body);
          setEditorLoadFailed(false);
        } else {
          setEditorLoadFailed(true);
          setEditorError(`[${res.code}] ${res.message}`);
        }
      } catch (err) {
        if (docReadSeqRef.current !== reqSeq) return;
        setEditorLoadFailed(true);
        setEditorError(err instanceof Error ? err.message : "读取 SKILL.md 失败");
      } finally {
        if (docReadSeqRef.current === reqSeq) {
          setEditorLoading(false);
        }
      }
    },
    [readDoc],
  );

  const handleSaveDoc = useCallback( // 校验并原子保存 SKILL.md（失败时保留草稿输入）
    async (draft: { slug: string; body: string; name?: string; description?: string }) => {
      setEditorSaving(true);
      setEditorError(null);
      try {
        const res = await saveDoc(draft);
        if (res.ok) {
          toast.show(`已保存 ${draft.slug}/SKILL.md`, { variant: "success" });
          setEditorSlug(null);
          await refreshSkills();
        } else {
          setEditorError(`[${res.code}] ${res.message}`);
        }
      } catch (err) {
        setEditorError(err instanceof Error ? err.message : "保存 SKILL.md 失败");
      } finally {
        setEditorSaving(false);
      }
    },
    [refreshSkills, saveDoc, toast],
  );

  const filterCounts = useMemo(() => computeSkillFilterCounts(skills), [skills]); // 统计三态筛选数量
  const filteredSkills = useMemo(() => { // 搜索筛选 + 排序组合
    const matched = filterSkills(skills, { query: searchQuery, filter: filterMode });
    return sortSkills(matched, sortBy);
  }, [filterMode, searchQuery, skills, sortBy]);

  const filterItems = useMemo(
    () =>
      SKILL_FILTER_OPTIONS.map((opt) => ({
        value: opt.id,
        label: opt.label,
        count: filterCounts[opt.id],
        testID: `pcc-skills-filter-${opt.id}`,
      })),
    [filterCounts],
  );

  const allVisibleExpanded = // 当前可见列表是否已全部展开
    filteredSkills.length > 0 && filteredSkills.every((skill) => expandedSlugs.has(skill.slug));

  const handleToggleExpandAll = useCallback(() => { // 一键全部展开 / 全部收起当前可见技能矩阵
    if (allVisibleExpanded) {
      setExpandedSlugs(createInitialExpandedSkillSlugs());
      return;
    }
    setExpandedSlugs(new Set(filteredSkills.map((skill) => skill.slug)));
  }, [allVisibleExpanded, filteredSkills]);

  return (
    <View testID="pcc-tab-panel-skills" style={styles.root}>
      {/* 1. 顶部概览与工具栏卡片 */}
      <View
        style={[
          styles.headerCard,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: derived.borderSubtle,
          },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={styles.titleGroup}>
            <Icon name="Sparkles" size={17} color={theme.colors.accent} />
            <Text style={[styles.title, { color: theme.colors.foreground }]}>
              Skills 软链矩阵
            </Text>
            <StatusPill
              theme={theme}
              label={`共 ${skills.length} 项`}
              tone="muted"
              showDot={false}
            />
            {filterCounts.issues > 0 && (
              <StatusPill
                theme={theme}
                label={`${filterCounts.issues} 项待处理`}
                tone="warning"
              />
            )}
          </View>

          <View style={styles.headerActions}>
            <CopyableBadge
              theme={theme}
              text={authorityDir}
              toastMessage={`已复制权威源目录 ${authorityDir}`}
              accessibilityLabel={`复制权威源目录 ${authorityDir}`}
              testID="pcc-skills-authority-dir-badge"
            />
            <Pressable
              testID="pcc-skill-create-btn"
              accessibilityRole="button"
              onPress={() => setCreateModalOpen(true)}
              style={({ pressed }) => [
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: pressed ? 0.84 : 1,
                },
              ]}
            >
              <Icon name="Plus" size={13} color={theme.colors.accentForeground} />
              <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>
                + 新建 Skill
              </Text>
            </Pressable>
          </View>
        </View>

        {/* 搜索框 + 三态分段筛选器 */}
        <View style={styles.toolbar}>
          <View
            style={[
              styles.searchWrap,
              isCompact && styles.searchWrapCompact,
              {
                borderColor: derived.borderSubtle,
                backgroundColor: theme.colors.surface2,
              },
            ]}
          >
            <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
            <TextInput
              testID="pcc-skills-search-input"
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder="搜索技能名、描述或目录..."
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[styles.searchInput, { color: theme.colors.foreground }]}
            />
            {searchQuery.length > 0 && (
              <IconActionButton
                theme={theme}
                icon="X"
                size={12}
                accessibilityLabel="清空搜索"
                onPress={() => setSearchQuery("")}
              />
            )}
          </View>

          <View style={styles.toolbarRight}>
            <SegmentedControl
              theme={theme}
              items={filterItems}
              value={filterMode}
              onChange={setFilterMode}
              compact={isCompact}
              testID="pcc-skills-filter-bar"
            />
          </View>
        </View>

        {/* 排序切换 + 一键全展/全收 */}
        <View style={styles.sortRow}>
          <View style={styles.sortChips}>
            <Text style={[styles.caption, { color: theme.colors.foregroundMuted }]}>排序：</Text>
            {SKILL_SORT_OPTIONS.map((opt) => {
              const active = sortBy === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  testID={`pcc-skills-sort-${opt.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setSortBy(opt.id)}
                  style={({ pressed }) => [
                    styles.sortChip,
                    {
                      backgroundColor: active ? derived.tintAccent : "transparent",
                      opacity: pressed ? 0.78 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.sortChipText,
                      { color: active ? theme.colors.accent : theme.colors.foregroundMuted },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <IconActionButton
            theme={theme}
            icon={allVisibleExpanded ? "ChevronsDownUp" : "ChevronsUpDown"}
            label={allVisibleExpanded ? "全部收起" : "全部展开"}
            size={13}
            disabled={filteredSkills.length === 0}
            accessibilityLabel={allVisibleExpanded ? "全部收起技能矩阵" : "全部展开技能矩阵"}
            testID="pcc-skills-toggle-all-btn"
            onPress={handleToggleExpandAll}
          />
        </View>
      </View>

      {/* 2. 扫描失败重试横幅 */}
      {loadError && (
        <View
          testID="pcc-skills-load-error-banner"
          accessibilityRole="alert"
          style={[
            styles.alertBox,
            {
              backgroundColor: derived.tintDanger,
              borderColor: derived.borderSubtle,
            },
          ]}
        >
          <View style={styles.alertContent}>
            <Text style={[styles.alertTitle, { color: theme.colors.statusDanger }]}>
              加载 Skills 软链矩阵失败
            </Text>
            <Text style={[styles.alertText, { color: theme.colors.foreground }]}>{loadError}</Text>
          </View>
          <Pressable
            testID="pcc-skills-retry-btn"
            accessibilityRole="button"
            onPress={() => {
              void refreshSkills();
            }}
            style={({ pressed }) => [
              styles.softBtn,
              { backgroundColor: theme.colors.surface1, opacity: pressed ? 0.8 : 1 },
            ]}
          >
            <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
            <Text style={[styles.softBtnText, { color: theme.colors.foreground }]}>重试</Text>
          </Pressable>
        </View>
      )}

      {/* 3. 冲突拒绝或操作异常告警横幅 */}
      {actionAlert && (
        <View
          testID="pcc-skills-error-banner"
          accessibilityRole="alert"
          style={[
            styles.alertBox,
            {
              backgroundColor: derived.tintDanger,
              borderColor: derived.borderSubtle,
            },
          ]}
        >
          <View style={styles.alertContent}>
            <Text style={[styles.alertTitle, { color: theme.colors.statusDanger }]}>
              软链操作已拦截
            </Text>
            <Text style={[styles.alertText, { color: theme.colors.foreground }]}>{actionAlert}</Text>
          </View>
          <IconActionButton
            theme={theme}
            icon="X"
            size={13}
            accessibilityLabel="关闭拦截提示"
            onPress={() => setActionAlert(null)}
          />
        </View>
      )}

      {/* 4. AGY 路径边界降噪条：默认收起单行柔和提示，若检测到 AGY 冲突/异常则自动展开高亮 */}
      {agyReadonly && (
        <View
          testID="pcc-skills-agy-readonly-card"
          style={[
            styles.agyNoticeCard,
            {
              backgroundColor: agyIssueSummary.hasIssue ? derived.tintWarning : theme.colors.surface2,
              borderColor: agyIssueSummary.hasIssue ? derived.borderStrong : derived.borderSubtle,
            },
          ]}
        >
          <Pressable
            testID="pcc-skills-agy-toggle-btn"
            accessibilityRole="button"
            accessibilityState={{ expanded: agyExpanded }}
            onPress={() => {
              agyUserToggledRef.current = true;
              setAgyExpanded((prev) => !prev);
            }}
            style={({ pressed }) => [styles.agyNoticeHeader, { opacity: pressed ? 0.82 : 1 }]}
          >
            <View style={styles.agyNoticeLeft}>
              <Icon
                name={agyIssueSummary.hasIssue ? "AlertTriangle" : "Info"}
                size={13}
                color={
                  agyIssueSummary.hasIssue ? theme.colors.statusWarning : theme.colors.foregroundMuted
                }
              />
              <Text
                numberOfLines={agyExpanded ? undefined : 1}
                style={[
                  styles.agyNoticeText,
                  {
                    color: agyIssueSummary.hasIssue
                      ? theme.colors.foreground
                      : theme.colors.foregroundMuted,
                  },
                ]}
              >
                AGY 只读路径边界：{agyReadonly.primaryDir}
                {agyIssueSummary.hasIssue
                  ? ` · 检测到 ${agyIssueSummary.conflictCount} 处冲突或配置异常`
                  : " · 扩展目录与 skills.json 仅只读展示，不写入宿主目录"}
              </Text>
            </View>

            <View style={styles.agyNoticeToggle}>
              {agyIssueSummary.hasIssue && (
                <StatusPill
                  theme={theme}
                  label={agyIssueSummary.hasJsonError ? "配置异常" : `冲突 ${agyIssueSummary.conflictCount}`}
                  tone="warning"
                />
              )}
              <Text style={[styles.caption, { color: theme.colors.foregroundMuted }]}>
                {agyExpanded ? "收起" : "展开"}
              </Text>
              <Icon
                name={agyExpanded ? "ChevronUp" : "ChevronDown"}
                size={13}
                color={theme.colors.foregroundMuted}
              />
            </View>
          </Pressable>

          {agyExpanded && (
            <View
              testID="pcc-skills-agy-details"
              style={[styles.agyDetailsBody, { borderTopColor: derived.borderSubtle }]}
            >
              <Text style={[styles.caption, { color: theme.colors.foreground }]}>
                skills.json（只读）：{agyReadonly.skillsJson.summary}
              </Text>
              {agyReadonly.skillsJson.parseError && (
                <Text style={[styles.caption, { color: theme.colors.statusDanger }]}>
                  解析告警：{agyReadonly.skillsJson.parseError}
                </Text>
              )}
              {agyReadonly.extraDirs.map((extra) => {
                const extraConflictCount = extra.entries.filter(
                  (e) =>
                    e.state === "conflict_dir" ||
                    e.state === "conflict_file" ||
                    e.state === "broken" ||
                    e.state === "drifted" ||
                    e.conflictsWithPrimary,
                ).length;
                return (
                  <Text
                    key={extra.dirPath}
                    style={[
                      styles.caption,
                      {
                        color:
                          extraConflictCount > 0
                            ? theme.colors.statusWarning
                            : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    只读目录 {extra.dirPath}：
                    {extra.exists
                      ? `发现 ${extra.entries.length} 项（冲突/异常 ${extraConflictCount}）`
                      : "未发现"}
                  </Text>
                );
              })}
            </View>
          )}
        </View>
      )}

      {/* 5. 首屏骨架 / 空态 / 权威源技能列表（默认折叠 5-CLI 矩阵，保留全部 E2E 契约） */}
      {loading && !initialLoaded ? (
        <LoadingSkeleton
          theme={theme}
          cardCount={4}
          compact={isCompact}
          testID="pcc-skills-loading-skeleton"
        />
      ) : skills.length === 0 ? (
        <EmptyState
          theme={theme}
          icon="Sparkles"
          title="暂未发现受管技能"
          description={`权威目录 ${authorityDir} 下暂未扫描到包含 SKILL.md 的技能目录。`}
          actionLabel="重新扫描"
          actionTestID="pcc-skills-empty-rescan-btn"
          onAction={() => {
            void refreshSkills();
          }}
          testID="pcc-skills-empty"
        />
      ) : filteredSkills.length === 0 ? (
        <EmptyState
          theme={theme}
          icon="Search"
          title="没有匹配的技能"
          description="请尝试更换搜索关键词，或重置状态筛选查看全部技能。"
          actionLabel="重置筛选"
          actionTestID="pcc-skills-reset-filter-btn"
          onAction={() => {
            setSearchQuery("");
            setFilterMode("all");
          }}
          testID="pcc-skills-filter-empty"
        />
      ) : (
        <View style={styles.listWrap}>
          {filteredSkills.map((skill) => {
            const summary = summarizeSkillLinks(skill);
            const isExpanded = isSkillMatrixExpanded(expandedSlugs, skill.slug);
            const repairableCount = summary.brokenCount + summary.driftedCount;
            const hasIssues = summary.issueCount > 0;
            const quickRepairBusy = busyKey === `${skill.slug}:quick-repair`;
            const issueBarColor =
              summary.conflictCount > 0
                ? theme.colors.statusDanger
                : repairableCount > 0
                  ? theme.colors.statusWarning
                  : null;

            return (
              <View
                key={skill.slug}
                testID={`pcc-skill-card-${skill.slug}`}
                style={[
                  styles.skillCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: hasIssues ? derived.borderStrong : derived.borderSubtle,
                  },
                ]}
              >
                {issueBarColor && (
                  <View style={[styles.issueBar, { backgroundColor: issueBarColor }]} />
                )}

                <View
                  testID={`pcc-skill-row-${skill.slug}`}
                  style={[
                    styles.skillCardInner,
                    issueBarColor ? styles.skillCardInnerWithBar : null,
                  ]}
                >
                  {/* 折叠摘要行：名称 + X/5 已链接 StatusPill + 柔和 5-CLI 徽标行 + 头部修复引导 + 展开/编辑 */}
                  <View style={styles.skillSummaryRow}>
                    <Pressable
                      testID={`pcc-skill-toggle-expand-${skill.slug}`}
                      accessibilityRole="button"
                      accessibilityState={{ expanded: isExpanded }}
                      onPress={() => {
                        setExpandedSlugs((prev) => toggleSkillMatrixExpanded(prev, skill.slug));
                      }}
                      style={styles.skillSummaryLeft}
                    >
                      <Icon
                        name={isExpanded ? "ChevronDown" : "ChevronRight"}
                        size={14}
                        color={theme.colors.foregroundMuted}
                      />
                      <Text numberOfLines={1} style={[styles.skillNameText, { color: theme.colors.foreground }]}>
                        {skill.name}
                      </Text>
                      {skill.name !== skill.slug && (
                        <Text numberOfLines={1} style={[styles.skillSlugText, { color: theme.colors.foregroundMuted }]}>
                          {skill.slug}
                        </Text>
                      )}

                      <StatusPill
                        theme={theme}
                        label={summary.linkedRatioLabel}
                        tone={
                          summary.issueCount > 0
                            ? summary.conflictCount > 0
                              ? "danger"
                              : "warning"
                            : summary.linkedCount > 0
                              ? "success"
                              : "muted"
                        }
                        testID={`pcc-skill-summary-badge-${skill.slug}`}
                      />

                      {summary.conflictCount > 0 && (
                        <StatusPill
                          theme={theme}
                          label={`冲突 ${summary.conflictCount}`}
                          tone="danger"
                          showDot={false}
                          testID={`pcc-skill-conflict-badge-${skill.slug}`}
                        />
                      )}
                      {repairableCount > 0 && (
                        <StatusPill
                          theme={theme}
                          label={`断链/漂移 ${repairableCount}`}
                          tone="warning"
                          showDot={false}
                          testID={`pcc-skill-warning-badge-${skill.slug}`}
                        />
                      )}
                    </Pressable>

                    <View style={styles.skillSummaryRight}>
                      {/* 柔和 5-CLI 软链状态徽标行 */}
                      <View style={styles.miniCliRow}>
                        {COMPACT_CLI_ORDER.map((targetId) => {
                          const state: ClientSkillLinkState =
                            skill.links[targetId]?.state ?? "unlinked";
                          const stateMeta = getClientSkillStateMeta(state);
                          const isUnlinked = state === "unlinked";
                          const palette = isUnlinked ? null : getToneTint(derived, stateMeta.tone);
                          const suffix =
                            state === "broken" || state === "drifted"
                              ? " ✕"
                              : state === "conflict_dir" || state === "conflict_file"
                                ? " !"
                                : "";
                          return (
                            <View
                              key={targetId}
                              style={[
                                styles.miniCliPill,
                                {
                                  backgroundColor: palette ? palette.bg : theme.colors.surface2,
                                },
                              ]}
                            >
                              <Text
                                style={[
                                  styles.miniCliText,
                                  {
                                    color: palette ? palette.fg : theme.colors.foregroundMuted,
                                  },
                                ]}
                              >
                                {CLI_SHORT_LABELS[targetId]}
                                {suffix}
                              </Text>
                            </View>
                          );
                        })}
                      </View>

                      {/* 断链/漂移头部突出一键修复引导；仅冲突时一键展开排查 */}
                      {repairableCount > 0 ? (
                        <Pressable
                          testID={`pcc-skill-quick-repair-${skill.slug}`}
                          accessibilityRole="button"
                          disabled={quickRepairBusy}
                          onPress={() => {
                            void handleQuickRepairSkill(skill);
                          }}
                          style={({ pressed }) => [
                            styles.softBtn,
                            {
                              backgroundColor: derived.tintWarning,
                              opacity: quickRepairBusy ? 0.5 : pressed ? 0.78 : 1,
                            },
                          ]}
                        >
                          <Icon name="Wrench" size={11} color={theme.colors.statusWarning} />
                          <Text style={[styles.softBtnText, { color: theme.colors.statusWarning }]}>
                            {quickRepairBusy ? "修复中..." : "修复"}
                          </Text>
                        </Pressable>
                      ) : summary.conflictCount > 0 && !isExpanded ? (
                        <Pressable
                          testID={`pcc-skill-quick-conflict-${skill.slug}`}
                          accessibilityRole="button"
                          onPress={() => {
                            setExpandedSlugs((prev) => {
                              const next = new Set(prev);
                              next.add(skill.slug);
                              return next;
                            });
                          }}
                          style={({ pressed }) => [
                            styles.softBtn,
                            {
                              backgroundColor: derived.tintDanger,
                              opacity: pressed ? 0.78 : 1,
                            },
                          ]}
                        >
                          <Icon name="ShieldAlert" size={11} color={theme.colors.statusDanger} />
                          <Text style={[styles.softBtnText, { color: theme.colors.statusDanger }]}>
                            排查冲突
                          </Text>
                        </Pressable>
                      ) : null}

                      {/* 保留 E2E 契约 pcc-skill-expand-btn-${slug} */}
                      <Pressable
                        testID={`pcc-skill-expand-btn-${skill.slug}`}
                        accessibilityRole="button"
                        accessibilityState={{ expanded: isExpanded }}
                        onPress={() => {
                          setExpandedSlugs((prev) => toggleSkillMatrixExpanded(prev, skill.slug));
                        }}
                        style={({ pressed }) => [
                          styles.softBtn,
                          {
                            backgroundColor: theme.colors.surface2,
                            opacity: pressed ? 0.78 : 1,
                          },
                        ]}
                      >
                        <Icon
                          name={isExpanded ? "ChevronUp" : "ChevronDown"}
                          size={12}
                          color={theme.colors.foreground}
                        />
                        <Text style={[styles.softBtnText, { color: theme.colors.foreground }]}>
                          {isExpanded ? "收起" : "管理"}
                        </Text>
                      </Pressable>

                      <IconActionButton
                        theme={theme}
                        icon="Edit3"
                        size={13}
                        tone="accent"
                        title={`编辑 ${skill.slug}/SKILL.md`}
                        accessibilityLabel={`编辑 ${skill.slug} 的 SKILL.md`}
                        testID={`pcc-skill-edit-${skill.slug}`}
                        onPress={() => {
                          void openDocEditor(skill);
                        }}
                      />
                    </View>
                  </View>

                  {/* 展开态：技能描述 + 源路径复制 + 完整 5-CLI 操作矩阵（严格默认折叠） */}
                  {isExpanded && (
                    <View
                      testID={`pcc-skill-matrix-${skill.slug}`}
                      style={[styles.matrixContainer, { borderTopColor: derived.borderSubtle }]}
                    >
                      <View style={styles.matrixMetaRow}>
                        {skill.description ? (
                          <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted, flex: 1 }]}>
                            {skill.description}
                          </Text>
                        ) : (
                          <View />
                        )}
                        <CopyableBadge
                          theme={theme}
                          text={skill.skillFilePath}
                          toastMessage={`已复制 ${skill.slug}/SKILL.md 路径`}
                          accessibilityLabel={`复制 ${skill.slug} 源文件路径`}
                        />
                      </View>

                      <View style={styles.matrixGrid}>
                        {CLIENT_SKILL_CLI_TARGETS.map((targetId) => {
                          const entry = skill.links[targetId];
                          const state: ClientSkillLinkState = entry?.state ?? "unlinked";
                          const stateMeta = getClientSkillStateMeta(state);
                          const cellKey = `${skill.slug}:${targetId}`;
                          const isBusy = busyKey === cellKey || quickRepairBusy;
                          const isConflict = state === "conflict_dir" || state === "conflict_file";
                          const needsRepair = state === "broken" || state === "drifted";

                          return (
                            <View
                              key={targetId}
                              testID={`pcc-skill-cell-${skill.slug}-${targetId}`}
                              style={[
                                styles.cliCell,
                                isCompact && styles.cliCellCompact,
                                {
                                  borderColor: isConflict
                                    ? derived.borderStrong
                                    : derived.borderSubtle,
                                  backgroundColor: isConflict
                                    ? derived.tintDanger
                                    : theme.colors.surface0,
                                },
                              ]}
                            >
                              <View style={styles.cliHeader}>
                                <Text style={[styles.cliLabel, { color: theme.colors.foreground }]}>
                                  {CLI_LABELS[targetId]}
                                </Text>
                                <StatusPill
                                  theme={theme}
                                  label={stateMeta.label}
                                  tone={stateMeta.tone}
                                />
                              </View>

                              {(isConflict || needsRepair) && entry?.linkPath && (
                                <Text
                                  testID={`pcc-skill-path-${skill.slug}-${targetId}`}
                                  style={[
                                    styles.pathText,
                                    {
                                      color: isConflict
                                        ? theme.colors.statusDanger
                                        : theme.colors.foregroundMuted,
                                    },
                                  ]}
                                >
                                  {isConflict
                                    ? `冲突路径：${entry.linkPath}`
                                    : `目标：${entry.actualTarget ?? entry.linkPath}`}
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
                                    style={({ pressed }) => [
                                      styles.softBtn,
                                      {
                                        backgroundColor: derived.tintAccent,
                                        opacity: isBusy ? 0.5 : pressed ? 0.78 : 1,
                                      },
                                    ]}
                                  >
                                    <Text style={[styles.softBtnText, { color: theme.colors.accent }]}>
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
                                    style={({ pressed }) => [
                                      styles.softBtn,
                                      {
                                        backgroundColor: theme.colors.surface2,
                                        opacity: isBusy ? 0.5 : pressed ? 0.78 : 1,
                                      },
                                    ]}
                                  >
                                    <Text style={[styles.softBtnText, { color: theme.colors.foreground }]}>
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
                                      style={({ pressed }) => [
                                        styles.softBtn,
                                        {
                                          backgroundColor: derived.tintWarning,
                                          opacity: isBusy ? 0.5 : pressed ? 0.78 : 1,
                                        },
                                      ]}
                                    >
                                      <Text
                                        style={[
                                          styles.softBtnText,
                                          { color: theme.colors.statusWarning },
                                        ]}
                                      >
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
                                      style={({ pressed }) => [
                                        styles.softBtn,
                                        {
                                          backgroundColor: theme.colors.surface2,
                                          opacity: isBusy ? 0.5 : pressed ? 0.78 : 1,
                                        },
                                      ]}
                                    >
                                      <Text
                                        style={[
                                          styles.softBtnText,
                                          { color: theme.colors.foregroundMuted },
                                        ]}
                                      >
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
                                      void handleToggle(skill.slug, targetId, true); // 点击由服务端明确拒绝并展示冲突类型与路径，绝不覆写
                                    }}
                                    style={({ pressed }) => [
                                      styles.softBtn,
                                      {
                                        backgroundColor: theme.colors.surface1,
                                        opacity: isBusy ? 0.5 : pressed ? 0.78 : 1,
                                      },
                                    ]}
                                  >
                                    <Icon
                                      name="ShieldAlert"
                                      size={12}
                                      color={theme.colors.statusDanger}
                                    />
                                    <Text
                                      style={[
                                        styles.softBtnText,
                                        { color: theme.colors.statusDanger },
                                      ]}
                                    >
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
              </View>
            );
          })}
        </View>
      )}

      {/* 6. SKILL.md 在线编辑器弹窗 */}
      <SkillDocEditorModal
        open={editorSlug !== null}
        theme={theme}
        slug={editorSlug}
        initialName={editorName}
        initialDescription={editorDesc}
        initialBody={editorBody}
        loading={editorLoading}
        loadFailed={editorLoadFailed}
        saving={editorSaving}
        errorMessage={editorError}
        onSave={(draft) => {
          void handleSaveDoc(draft);
        }}
        onClose={() => {
          docReadSeqRef.current += 1;
          setEditorSlug(null);
          setEditorLoading(false);
          setEditorLoadFailed(false);
          setEditorError(null);
        }}
      />

      {/* 6. B2b Skill 模板新建脚手架弹窗 */}
      <SkillCreateModal
        open={createModalOpen}
        theme={theme}
        onCreated={async () => {
          await refreshSkills();
        }}
        onClose={() => setCreateModalOpen(false)}
      />
    </View>
  );
}
