import type { CliBinaryStatus } from "../../../shared/rpc"; // 引入本机 CLI 二进制只读探测契约类型
import type {
  DimensionStatus,
  ManagedTargetId,
  SnapshotSummary,
  TakeoverDimension,
  TargetInspection,
} from "../../../shared/types"; // 引入受管 CLI 目标、快照与维度领域类型
import type { SemanticTone } from "../../shell/tokens"; // 引入全局语义色调枚举

// 改动原因：T03a+P3 抽离工具接管 Tab 的纯函数进度统计、状态筛选、本机二进制探测分类、历史快照选择与三步向导元数据，供 TakeoverTab / TakeoverModal 与 Node 单测共享；影响范围：client/tabs/takeover/

export interface TakeoverWizardStepMeta { // 接管三步向导步骤定义
  readonly step: 1 | 2 | 3;
  readonly shortLabel: string;
  readonly title: string;
}

export const TAKEOVER_WIZARD_STEPS: readonly TakeoverWizardStepMeta[] = [
  { step: 1, shortLabel: "① 维度与本机探测", title: "确认本机 CLI 与接管维度" },
  { step: 2, shortLabel: "② 审阅红绿 Diff 与备份点", title: "核对脱敏差异与写前快照" },
  { step: 3, shortLabel: "③ 写入完成与生效指引", title: "确认写入与重启验证" },
];

export const TAKEOVER_DIMENSION_IMPACT: Readonly<Record<TakeoverDimension, string>> = {
  providers: "将模型请求地址重定向至本地 PCC 网关，并在写入前自动备份原配置文件",
  mcp: "将 MCP 端点切换为本地 PCC 托管端点（支持按 Agent 隔离授权与字节预算）",
};

export type TakeoverBinaryClassificationKind =
  | "not_installed"
  | "installed_no_config"
  | "installed"
  | "unknown";

export interface TakeoverBinaryView { // 本机二进制探测结合配置状态后的清晰展示模型
  readonly kind: TakeoverBinaryClassificationKind;
  readonly badgeLabel: string;
  readonly tone: SemanticTone;
  readonly detail: string;
  readonly installHint?: string;
}

export interface TakeoverSuccessNotice { // 接管提交成功后的第 3 步生效验证指引模型
  readonly targetId: ManagedTargetId;
  readonly displayName: string;
  readonly snapshotId: string;
  readonly profile?: string;
  readonly dimensions: readonly TakeoverDimension[];
}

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
 * 结合 pcc.cli.detect_binaries 探测结果与目标配置状态，清晰区分：
 * - Missing + 未安装 CLI 二进制（附 installHint）
 * - Missing + 已安装 CLI 二进制但尚无配置（附 version，说明接管时按需初始化）
 * - 已有配置 + 已安装 / 未检测到二进制
 */
export function classifyTakeoverBinaryState(
  target: Pick<TargetInspection, "status" | "displayName">,
  binary?: CliBinaryStatus | null,
): TakeoverBinaryView {
  if (!binary) {
    return {
      kind: "unknown",
      badgeLabel: "探测中",
      tone: "muted",
      detail: "正在只读探测本机 CLI 二进制与版本信息",
    };
  }
  if (!binary.installed) {
    return {
      kind: "not_installed",
      badgeLabel: `未安装 ${binary.binaryName}`,
      tone: "warning",
      detail: `未检测到本机 CLI 二进制（${binary.binaryName}）`,
      installHint: binary.installHint,
    };
  }
  const versionText = binary.version?.trim() ? ` ${binary.version.trim()}` : "";
  if (target.status === "Missing") {
    return {
      kind: "installed_no_config",
      badgeLabel: `已安装${versionText} · 尚无配置`,
      tone: "accent",
      detail: `已安装 ${binary.binaryName}${versionText}，但尚无本机配置，接管时将按需初始化`,
    };
  }
  return {
    kind: "installed",
    badgeLabel: `已安装${versionText}`,
    tone: "success",
    detail: `本机已安装 ${binary.binaryName}${versionText}${binary.resolvedPath ? `（${binary.resolvedPath}）` : ""}`,
  };
}

/**
 * 为单张 CLI 卡片生成单行清晰状态说明，避免噪音堆砌；当提供本机二进制探测结果时，清晰区分 Missing 的两种子态。
 */
export function formatTakeoverStatusNote(
  target: TargetInspection,
  binary?: CliBinaryStatus | null,
): { text: string; tone: SemanticTone } {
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
    case "Missing": {
      if (binary && !binary.installed) {
        return { text: `未安装 CLI 二进制 · ${binary.installHint}`, tone: "warning" };
      }
      if (binary && binary.installed) {
        const ver = binary.version?.trim() ? `（${binary.version.trim()}）` : "";
        return { text: `已安装${ver}但尚无配置，接管时按需初始化`, tone: "accent" };
      }
      return { text: "未检测到本机配置，接管时将按需初始化", tone: "muted" };
    }
    default:
      return { text: "当前为原生配置，尚未纳入控制中心", tone: "muted" };
  }
}

/**
 * 格式化快照类型的中文语义标签。
 */
export function formatSnapshotKindLabel(kind: SnapshotSummary["kind"]): string {
  switch (kind) {
    case "takeover":
      return "接管前像";
    case "restore_pre_image":
      return "还原前像";
    case "hook_edit":
      return "Hook 编辑前像";
  }
}

// 详情、预览与还原确认共用同一档视图，保留 profiles 供切档。
export function selectTakeoverProfile(target: TargetInspection, profile: string): TargetInspection {
  if (target.targetId !== "hermes") return target;
  const inspection = target.profileInspections?.[profile];
  const source = target.profiles?.[profile] ?? (target.settings?.profile === profile ? target.settings : undefined);
  const settings = { ...source, profile };
  if (inspection) return { ...target, ...inspection, settings };
  // 兼容无独立状态的旧扫描结果，只展示能确定归属的文件及诊断。
  const suffix = profile === "default" ? "/.hermes/config.yaml" : `/.hermes/profiles/${profile}/config.yaml`;
  const matches = (path: string) => path.replace(/\\/g, "/").endsWith(suffix);
  return {
    ...target, settings, files: target.files.filter((file) => matches(file.path)),
    parseErrors: target.parseErrors.filter((error) => matches(error.filePath)),
    magpieRefs: target.magpieRefs.filter((ref) => matches(ref.filePath)),
    notes: target.settings?.profile === profile ? target.notes : [],
  };
}

/**
 * 筛选指定目标可用于历史还原确认的快照清单（按时间倒序保留 takeover 与 restore_pre_image 等同目标快照）。
 */
export function listRestorableSnapshotsForTarget(
  snapshots: readonly SnapshotSummary[],
  targetId: ManagedTargetId,
  profile = "default",
): SnapshotSummary[] {
  return snapshots
    .filter((snap) => snap.targetId === targetId && (snap.kind === "takeover" || snap.kind === "restore_pre_image")
      && (targetId !== "hermes" || (snap.profile ?? "default") === profile))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * 为指定目标选取默认还原快照：优先选中最新 kind === "takeover" 快照，缺省回退同目标最新可用快照。
 */
export function pickDefaultRestoreSnapshot(
  snapshots: readonly SnapshotSummary[],
  targetId: ManagedTargetId,
  profile = "default",
): SnapshotSummary | null {
  const candidates = listRestorableSnapshotsForTarget(snapshots, targetId, profile);
  if (candidates.length === 0) return null;
  const latestTakeover = candidates.find((snap) => snap.kind === "takeover");
  return latestTakeover ?? candidates[0] ?? null;
}

/**
 * 当某个目标还原成功后，若顶部仍展示同一目标的「③ 接管完成与生效验证指引」横幅则自动清除，避免残存过期的已接管引导。
 */
export function clearTakeoverSuccessNoticeForTarget(
  notice: TakeoverSuccessNotice | null,
  targetId: ManagedTargetId | string | null | undefined,
): TakeoverSuccessNotice | null {
  if (!notice || !targetId) return notice;
  return notice.targetId === targetId ? null : notice;
}
