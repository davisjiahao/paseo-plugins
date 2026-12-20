import { getSkillStateMeta, type StatusBadgeMeta } from "../../shell/tokens"; // 引入共享 Skill 状态全中文映射与语义色
import {
  type AgyReadonlyClientView,
  CLIENT_SKILL_CLI_TARGETS,
  type ClientSkillCliTargetId,
  type ClientSkillLinkState,
} from "./rpc"; // 引入 5-CLI 固定顺序、客户端 6 态枚举与 AGY 只读视图类型

// 改动原因：新增 SkillsTab 纯 TypeScript 辅助函数集；业务背景：支持关键词（名称/描述/目录）不区分大小写搜索、三态筛选胶囊（全部/已链接/异常或冲突）、摘要计数（如 3/5 已链接）、默认折叠 5-CLI 矩阵及 tokens.ts 语义色复用（T05a）；影响范围：client/tabs/skills/

export interface SkillRowItem { // 技能列表单行视图类型（由 SkillsTab 与单测共用）
  readonly slug: string; // 权威源目录名
  readonly name: string; // SKILL.md 展示名称
  readonly description?: string; // 技能描述文本
  readonly skillFilePath: string; // SKILL.md 绝对路径
  readonly links: Readonly<
    Record<
      string,
      {
        readonly state: ClientSkillLinkState; // 该 CLI 软链当前状态
        readonly linkPath: string; // 目标 CLI 软链路径
        readonly actualTarget: string | null; // 软链实际指向目标
      }
    >
  >;
}

export type SkillFilterMode = "all" | "linked" | "issues"; // 顶部三态筛选胶囊枚举

export const SKILL_FILTER_OPTIONS: ReadonlyArray<{ readonly id: SkillFilterMode; readonly label: string }> = [ // 三态筛选胶囊定义
  { id: "all", label: "全部" }, // 显示全部匹配关键词的技能
  { id: "linked", label: "已链接" }, // 至少在 1 个 CLI 上存在有效软链
  { id: "issues", label: "异常/冲突" }, // 存在断链、漂移或实体文件/目录冲突
];

export interface SkillLinkSummary { // 单个 Skill 跨 5-CLI 的紧凑摘要统计
  readonly totalCount: number; // 受管 CLI 总数（5）
  readonly linkedCount: number; // 已链接 CLI 数量
  readonly unlinkedCount: number; // 未链接 CLI 数量
  readonly brokenCount: number; // 断链数量
  readonly driftedCount: number; // 漂移数量
  readonly conflictCount: number; // 冲突（目录/文件）数量
  readonly issueCount: number; // 异常总数（断链 + 漂移 + 冲突）
  readonly linkedRatioLabel: string; // 单行紧凑摘要标签，如 "3/5 已链接"
}

export function summarizeSkillLinks( // 统计单技能在 5-CLI 矩阵中的链接与异常分布
  skill: Pick<SkillRowItem, "links">,
  targets: readonly ClientSkillCliTargetId[] = CLIENT_SKILL_CLI_TARGETS,
): SkillLinkSummary {
  let linkedCount = 0; // 已链接计数
  let unlinkedCount = 0; // 未链接计数
  let brokenCount = 0; // 断链计数
  let driftedCount = 0; // 漂移计数
  let conflictCount = 0; // 冲突计数

  for (const targetId of targets) { // 按固定 5-CLI 顺序统计
    const state: ClientSkillLinkState = skill.links[targetId]?.state ?? "unlinked"; // 缺失项视作未链接
    if (state === "linked") {
      linkedCount += 1;
    } else if (state === "broken") {
      brokenCount += 1;
    } else if (state === "drifted") {
      driftedCount += 1;
    } else if (state === "conflict_dir" || state === "conflict_file") {
      conflictCount += 1;
    } else {
      unlinkedCount += 1;
    }
  }

  const issueCount = brokenCount + driftedCount + conflictCount; // 汇总全部异常/冲突数
  const totalCount = targets.length; // 受管 CLI 总数
  return {
    totalCount,
    linkedCount,
    unlinkedCount,
    brokenCount,
    driftedCount,
    conflictCount,
    issueCount,
    linkedRatioLabel: `${linkedCount}/${totalCount} 已链接`, // 供卡片折叠态单行摘要直接展示
  };
}

export function matchesSkillSearch(skill: SkillRowItem, rawQuery: string): boolean { // 按技能名、目录 slug/文件路径、描述不区分大小写匹配
  const query = rawQuery.trim().toLowerCase(); // 规整搜索词
  if (!query) return true; // 空搜索放行全部技能
  const fields = [skill.name, skill.slug, skill.description ?? "", skill.skillFilePath]; // 覆盖名称、目录与描述三类字段
  return fields.some((field) => field.toLowerCase().includes(query)); // 任一字段命中即匹配
}

export function matchesSkillFilter(skill: SkillRowItem, filter: SkillFilterMode): boolean { // 判断单技能是否满足三态胶囊筛选
  if (filter === "all") return true; // 全部模式不筛状态
  const summary = summarizeSkillLinks(skill); // 计算 5-CLI 摘要
  if (filter === "linked") return summary.linkedCount > 0; // 已链接：至少有 1 个 CLI 已链接
  return summary.issueCount > 0; // 异常/冲突：存在断链、漂移或实体冲突
}

export function filterSkills( // 组合关键词搜索与状态胶囊筛选
  skills: readonly SkillRowItem[],
  options: { readonly query: string; readonly filter: SkillFilterMode },
): SkillRowItem[] {
  return skills.filter((skill) => matchesSkillSearch(skill, options.query) && matchesSkillFilter(skill, options.filter)); // 同时满足关键词与状态筛选
}

export function computeSkillFilterCounts( // 计算三态胶囊各自的实时数量（供顶部胶囊计数显示）
  skills: readonly SkillRowItem[],
): Record<SkillFilterMode, number> {
  let linked = 0; // 已链接技能数
  let issues = 0; // 含异常/冲突技能数
  for (const skill of skills) {
    const summary = summarizeSkillLinks(skill);
    if (summary.linkedCount > 0) linked += 1;
    if (summary.issueCount > 0) issues += 1;
  }
  return {
    all: skills.length, // 全部总数
    linked,
    issues,
  };
}

export function createInitialExpandedSkillSlugs(): ReadonlySet<string> { // 创建初始展开技能集合（默认全部折叠 5-CLI 矩阵）
  return new Set<string>(); // 空集合保证几十个 Skill 默认仅渲染紧凑单行摘要
}

export function isSkillMatrixExpanded( // 判断指定技能卡是否已展开 5-CLI 矩阵
  expandedSlugs: ReadonlySet<string>,
  slug: string,
): boolean {
  return expandedSlugs.has(slug); // 存在即表示展开
}

export function toggleSkillMatrixExpanded( // 不可变切换指定技能卡的 5-CLI 矩阵展开状态
  expandedSlugs: ReadonlySet<string>,
  slug: string,
): Set<string> {
  const next = new Set(expandedSlugs); // 复制集合保证引用不可变
  if (next.has(slug)) { // 已展开则折叠
    next.delete(slug);
  } else { // 已折叠则展开
    next.add(slug);
  }
  return next; // 返回更新后集合
}

export function getClientSkillStateMeta(state: ClientSkillLinkState): StatusBadgeMeta { // 将客户端 6 态映射为 tokens.ts 中文文案与语义色
  switch (state) {
    case "linked":
      return getSkillStateMeta("linked"); // 已链接 (success)
    case "broken":
      return getSkillStateMeta("broken"); // 断链 (danger)
    case "drifted":
      return getSkillStateMeta("drift"); // 已漂移 (warning)
    case "conflict_dir":
      return { ...getSkillStateMeta("conflict"), label: "实体目录冲突" }; // 实体目录冲突 (danger)
    case "conflict_file":
      return { ...getSkillStateMeta("conflict"), label: "普通文件冲突" }; // 普通文件冲突 (danger)
    default:
      return getSkillStateMeta("unlinked"); // 未链接 (muted)
  }
}

export type SkillSortMode = "issues_first" | "linked_desc" | "name"; // Skills 列表排序模式枚举

export const SKILL_SORT_OPTIONS: ReadonlyArray<{ readonly id: SkillSortMode; readonly label: string }> = [ // 排序切换项定义
  { id: "issues_first", label: "异常优先" }, // 断链/漂移/冲突置顶便于优先处理
  { id: "linked_desc", label: "链接数优先" }, // 按已链接 CLI 数量降序排列
  { id: "name", label: "按名称" }, // 按技能名称字母序稳定排列
];

function compareSkillNameAsc(a: SkillRowItem, b: SkillRowItem): number { // 稳定名称兜底排序
  const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  return byName !== 0 ? byName : a.slug.localeCompare(b.slug);
}

/**
 * 纯函数对技能列表进行排序（不修改原数组）：支持异常优先、已链接数降序、按名称升序。
 */
export function sortSkills(
  skills: readonly SkillRowItem[],
  sortBy: SkillSortMode,
): SkillRowItem[] {
  if (skills.length <= 1) return [...skills];
  const decorated = skills.map((skill) => ({
    skill,
    summary: summarizeSkillLinks(skill),
  }));

  decorated.sort((a, b) => {
    if (sortBy === "issues_first") {
      if (b.summary.issueCount !== a.summary.issueCount) {
        return b.summary.issueCount - a.summary.issueCount;
      }
      if (b.summary.conflictCount !== a.summary.conflictCount) {
        return b.summary.conflictCount - a.summary.conflictCount;
      }
      if (b.summary.linkedCount !== a.summary.linkedCount) {
        return b.summary.linkedCount - a.summary.linkedCount;
      }
      return compareSkillNameAsc(a.skill, b.skill);
    }

    if (sortBy === "linked_desc") {
      if (b.summary.linkedCount !== a.summary.linkedCount) {
        return b.summary.linkedCount - a.summary.linkedCount;
      }
      if (b.summary.issueCount !== a.summary.issueCount) {
        return b.summary.issueCount - a.summary.issueCount;
      }
      return compareSkillNameAsc(a.skill, b.skill);
    }

    return compareSkillNameAsc(a.skill, b.skill);
  });

  return decorated.map((item) => item.skill);
}

/**
 * 统计 AGY 扩展只读目录与 skills.json 是否存在冲突、断链、漂移或解析异常，决定 AGY 提示条是否自动展开高亮。
 */
export function summarizeAgyReadonlyIssues(agy: AgyReadonlyClientView | null): {
  readonly hasIssue: boolean;
  readonly conflictCount: number;
  readonly extraEntryCount: number;
  readonly hasJsonError: boolean;
} {
  if (!agy) {
    return { hasIssue: false, conflictCount: 0, extraEntryCount: 0, hasJsonError: false };
  }
  const hasJsonError = Boolean((agy.skillsJson.exists && !agy.skillsJson.validJson) || agy.skillsJson.parseError);
  let conflictCount = 0;
  let extraEntryCount = 0;
  for (const extra of agy.extraDirs) {
    if (!extra.exists) continue;
    extraEntryCount += extra.entries.length;
    for (const entry of extra.entries) {
      if (
        entry.conflictsWithPrimary ||
        entry.state === "conflict_dir" ||
        entry.state === "conflict_file" ||
        entry.state === "broken" ||
        entry.state === "drifted"
      ) {
        conflictCount += 1;
      }
    }
  }
  return {
    hasIssue: hasJsonError || conflictCount > 0,
    conflictCount,
    extraEntryCount,
    hasJsonError,
  };
}
