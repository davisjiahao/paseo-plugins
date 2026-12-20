import type { DimensionStatus, TakeoverDimension, TargetInspection } from "../../../shared/types"; // 引入受管 CLI 目标与维度领域类型
import type { SemanticTone } from "../../shell/tokens"; // 引入全局语义色调枚举

// 改动原因：T03a 抽离工具接管 Tab 的纯函数进度统计、状态筛选与维度微胶囊格式化逻辑，供 TakeoverTab 与 Node 单测共享；影响范围：client/tabs/takeover/

export type TakeoverFilterKey = "all" | "takenOver" | "pending"; // 接管状态筛选胶囊枚举

export interface TakeoverFilterOption { // 筛选胶囊定义
  readonly key: TakeoverFilterKey;
  readonly label: string;
}

export const TAKEOVER_FILTER_OPTIONS: readonly TakeoverFilterOption[] = [
  { key: "all", label: "全部" },
  { key: "takenOver", label: "已接管" },
  { key: "pending", label: "待处理" },
];

export interface TakeoverHealthSummary { // 顶部健康总览条统计摘要
  readonly total: number; // 受管目标总数
  readonly takenOverCount: number; // 已接管数量
  readonly pendingCount: number; // 非已接管（待处理）数量
  readonly magpieCount: number; // 仍由 Magpie 托管的目标数
  readonly errorOrDriftCount: number; // 配置漂移或解析错误目标数
  readonly progressRatio: number; // 已接管占比 [0, 1]
  readonly progressTone: SemanticTone; // 进度条语义色
}

export interface TakeoverDimensionChip { // 单张 CLI 卡内的维度微胶囊模型
  readonly key: string;
  readonly label: string;
  readonly tone: SemanticTone;
}

/**
 * 统计受管 CLI 接管健康度进度、待处理计数与进度条色调。
 */
export function summarizeTakeoverHealth(targets: readonly TargetInspection[]): TakeoverHealthSummary {
  const total = targets.length;
  let takenOverCount = 0;
  let magpieCount = 0;
  let errorOrDriftCount = 0;

  for (const item of targets) {
    if (item.status === "TakenOver") {
      takenOverCount += 1;
    } else if (item.status === "Magpie-Managed") {
      magpieCount += 1;
    } else if (item.status === "Drifted" || item.status === "ParseError") {
      errorOrDriftCount += 1;
    }
  }

  const pendingCount = total - takenOverCount;
  const progressRatio = total > 0 ? takenOverCount / total : 0;
  const progressTone: SemanticTone =
    total === 0
      ? "muted"
      : errorOrDriftCount > 0
        ? "danger"
        : takenOverCount === total
          ? "success"
          : magpieCount > 0
            ? "warning"
            : "accent";

  return {
    total,
    takenOverCount,
    pendingCount,
    magpieCount,
    errorOrDriftCount,
    progressRatio,
    progressTone,
  };
}

/**
 * 按筛选胶囊过滤受管 CLI 目标列表，保持原始顺序且不修改入参数组。
 */
export function filterTakeoverTargets(
  targets: readonly TargetInspection[],
  filter: TakeoverFilterKey,
): TargetInspection[] {
  if (filter === "all") return [...targets];
  if (filter === "takenOver") return targets.filter((item) => item.status === "TakenOver");
  return targets.filter((item) => item.status !== "TakenOver");
}

/**
 * 判断目标卡片是否需要左侧警示色条突出显示（Magpie 托管 / 配置漂移 / 解析错误）。
 */
export function getTakeoverCardAccentTone(status: TargetInspection["status"]): SemanticTone | null {
  if (status === "Magpie-Managed") return "warning";
  if (status === "Drifted" || status === "ParseError") return "danger";
  return null;
}

const DIMENSION_BASE_LABELS: Readonly<Record<TakeoverDimension, string>> = {
  providers: "Providers",
  mcp: "MCP",
};

/**
 * 生成单张 CLI 卡片的托管维度微胶囊列表（含待迁移/漂移/解析错误微标注）。
 */
export function buildTakeoverDimensionChips(target: TargetInspection): TakeoverDimensionChip[] {
  const chips: TakeoverDimensionChip[] = target.applicableDimensions.map((dim) => {
    const base = DIMENSION_BASE_LABELS[dim] ?? dim;
    const status: DimensionStatus | undefined = target.dimensionStatuses[dim];
    if (status === "magpie_managed") {
      return { key: dim, label: `${base} 待迁移`, tone: "warning" };
    }
    if (status === "drifted") {
      return { key: dim, label: `${base} 漂移`, tone: "danger" };
    }
    if (status === "parse_error") {
      return { key: dim, label: `${base} 解析错`, tone: "danger" };
    }
    return { key: dim, label: base, tone: "muted" };
  });

  if (target.targetId === "agy") {
    chips.push({ key: "skills-ro", label: "Skills 只读", tone: "muted" });
  }
  return chips;
}

/**
 * 将目标首个配置文件路径缩短为易读路径（隐藏用户家目录绝对前缀）。
 */
export function formatTakeoverDisplayPath(target: TargetInspection): string {
  const rawPath = target.files[0]?.path;
  if (!rawPath) return "未检测到配置文件路径";
  const shortened = rawPath.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
  const slashIdx = shortened.lastIndexOf("/");
  if (slashIdx > 1) {
    return shortened.slice(0, slashIdx);
  }
  return shortened;
}

/**
 * 为单张 CLI 卡片生成单行清晰状态说明，避免噪音堆砌。
 */
export function formatTakeoverStatusNote(target: TargetInspection): { text: string; tone: SemanticTone } {
  if (target.parseErrors.length > 0) {
    return { text: `检测到 ${target.parseErrors.length} 处配置解析错误，请先修复语法`, tone: "danger" };
  }
  if (target.magpieRefs.length > 0) {
    return { text: `检测到 ${target.magpieRefs.length} 处 Magpie 3425 残余指向`, tone: "warning" };
  }
  switch (target.status) {
    case "TakenOver":
      return { text: "配置一致 · 0 漂移", tone: "muted" };
    case "Drifted":
      return { text: `配置偏离当前网关端口 ${target.activePort}`, tone: "danger" };
    case "Missing":
      return { text: "未检测到本机配置，接管时将按需初始化", tone: "muted" };
    default:
      return { text: "当前为原生配置，尚未纳入控制中心", tone: "muted" };
  }
}
