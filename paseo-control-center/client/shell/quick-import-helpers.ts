import type {
  ImportApplyItemCode,
  ImportItemKind,
  ImportPreviewItem,
  ImportPreviewSkipCode,
  ImportPreviewStatus,
  ImportSourceId,
  ImportSourcePreview,
} from "../../shared/rpc"; // 引入快速导入共享 RPC 枚举与条目契约
import { formatModelCapabilities, formatTokenLimit } from "../tabs/providers/providerPresetHelpers"; // 复用限值与能力中文格式化
import type { SemanticTone, StatusBadgeMeta } from "./tokens"; // 引入全站共享语义色调与中文状态徽标类型

type QuickImportModelMetaEntry = NonNullable<ImportPreviewItem["modelMetadata"]>[number];

// 改动原因：新建 QuickImportModal 纯 TS 辅助模块（T05b）；业务背景：统一承载全中文状态/类别/skipCode/secretStatus 格式化、routing_group 依赖联动勾选与冲突提示、以及 pcc.import.apply 新错误码与 rollbackWarnings 展示，严禁暴露明文或虚构 maskedSecret；影响范围：client/shell/QuickImportModal.tsx

export const IMPORT_KIND_FILTER_OPTIONS: ReadonlyArray<readonly [ImportItemKind | "all", string]> = [ // 快速导入分类筛选胶囊定义（含路由组）
  ["all", "全部"],
  ["mcp", "MCP"],
  ["provider", "Provider"],
  ["routing_group", "路由组"],
];

export type QuickImportWizardStep = 1 | 2 | 3; // P3：快速导入三步向导状态枚举

export interface QuickImportWizardStepMeta { // 三步向导步骤文案定义
  readonly step: QuickImportWizardStep;
  readonly shortLabel: string;
  readonly title: string;
}

export const QUICK_IMPORT_WIZARD_STEPS: readonly QuickImportWizardStepMeta[] = [
  { step: 1, shortLabel: "① 选择扫描来源", title: "查看并切换本机扫描来源" },
  { step: 2, shortLabel: "② 搜索/按来源折叠筛选 & 依赖联动", title: "按来源分组筛选与勾选条目" },
  { step: 3, shortLabel: "③ 导入结果报告", title: "查看写入结果与告警明细" },
];

export interface QuickImportSourceGroup { // 按来源分组折叠后的单组数据结构
  readonly sourceId: ImportSourceId;
  readonly displayName: string;
  readonly fileDisplayHint: string;
  readonly status: ImportSourcePreview["status"];
  readonly items: readonly ImportPreviewItem[];
  readonly selectableCount: number;
  readonly selectedCount: number;
}

export interface RoutingGroupDependencyAlert { // 单个已选中路由组的依赖完整性告警描述
  readonly groupItemId: string; // 路由组 itemId
  readonly groupName: string; // 路由组展示名
  readonly unselectedSelectableDeps: readonly ImportPreviewItem[]; // 可勾选但尚未勾选的同批依赖账号
  readonly unselectableOrMissingDepIds: readonly string[]; // 不可勾选（非 existing）或扫描缺失的依赖账号 ID
  readonly ambiguousCandidateGroups: ReadonlyArray<readonly ImportPreviewItem[]>; // 存在多候选歧义的依赖账号组（需用户仅择一勾选）
  readonly message: string; // 面向用户的中文清晰提示文案
}

export interface RoutingGroupDependencySummary { // 全局路由组依赖联动汇总结果
  readonly alerts: readonly RoutingGroupDependencyAlert[]; // 需要向用户展示的告警列表
  readonly unresolvedGroupIds: ReadonlySet<string>; // 存在未解决依赖的已选路由组 ID 集合
  readonly highlightedMissingDepIds: ReadonlySet<string>; // 需高亮提示的未选或不可选依赖账号 ID 集合
  readonly ambiguousCandidateIds: ReadonlySet<string>; // 处于多选一歧义中的候选账号 ID 集合（提示仅勾选 1 个目标账号）
  readonly canAutoSyncCount: number; // 可通过「一键同步依赖」自动补选的账号数量（不含多候选歧义组）
}

export interface ToggleImportItemResult { // 切换单个导入条目勾选态的完整输出
  readonly nextSelectedIds: Set<string>; // 更新后的跨源勾选集合
  readonly autoSelectedDependencies: readonly ImportPreviewItem[]; // 勾选路由组时自动同步勾选的同批依赖账号
  readonly ambiguousCandidateGroups: ReadonlyArray<readonly ImportPreviewItem[]>; // 多候选账号歧义组（禁止自动全勾，需用户择一）
  readonly missingOrUnselectableDependencies: readonly ImportPreviewItem[]; // 无法自动勾选的冲突/缺失依赖账号
  readonly missingUnknownDepIds: readonly string[]; // 当前预览批中未出现的缺失依赖 ID
  readonly dependentGroupConflictNotice: string | null; // 取消勾选被选中路由组依赖的账号时生成的清晰提示
}

export function getImportItemKindLabel(kind: ImportItemKind): string { // 获取导入条目类别全中文展示标签
  switch (kind) {
    case "mcp":
      return "MCP"; // MCP 服务
    case "provider":
      return "Provider"; // 上游 Provider 账号
    case "routing_group":
      return "路由组"; // 路由组编排条目
  }
}

export function getImportPreviewStatusMeta(status: ImportPreviewStatus): StatusBadgeMeta { // 映射预览五态到全中文标签与共享语义色调
  switch (status) {
    case "new":
      return { label: "将新增", tone: "success" }; // 可安全新增
    case "needs_credentials":
      return { label: "待补凭据", tone: "warning" }; // 缺静态密钥需后续补全
    case "existing":
      return { label: "已存在·跳过", tone: "muted" }; // 已在控制中心存在
    case "conflict":
      return { label: "冲突·跳过", tone: "warning" }; // 同名或同别名冲突
    case "unsupported":
      return { label: "不支持", tone: "danger" }; // 不支持的格式或非静态凭据
  }
}

export function formatImportSecretStatusMeta( // 将 secretStatus 格式化为中文凭据状态徽标（严禁显示明文或虚构 maskedSecret）
  secretStatus: ImportPreviewItem["secretStatus"],
): StatusBadgeMeta | null {
  if (secretStatus === "present") {
    return { label: "凭据已就绪", tone: "success" }; // 本地静态密钥存在
  }
  if (secretStatus === "missing") {
    return { label: "缺少凭据", tone: "warning" }; // 缺失静态密钥
  }
  return null; // 未携带该字段时不渲染
}

export function formatImportSkipCodeLabel(skipCode?: ImportPreviewSkipCode): string | null { // 将预览 skipCode 映射为全中文可读说明
  if (!skipCode) return null; // 无跳过码返回空
  switch (skipCode) {
    case "SKIP_DISABLED_OR_UNENABLED":
      return "源配置未启用或已隐藏，默认跳过";
    case "DUPLICATE_LOGIN_ID":
      return "存在重复 loginId，已跳过重复项";
    case "INVALID_SOURCE_PATH":
      return "源文件路径非法或存在越界风险，已拒绝";
    case "UNTRUSTED_TARGET":
      return "目标端点不在受信任白名单内，已跳过";
    case "NON_STATIC_CREDENTIAL":
      return "非静态凭据（动态令牌/交互授权），不支持直接导入";
  }
}

export function formatImportSourceError(src: ImportSourcePreview): string { // 格式化来源级扫描失败文案（含 INVALID_SOURCE_PATH 识别）
  if (src.errorCode === "INVALID_SOURCE_PATH") {
    return `${src.displayName}：检测到非法路径或符号链接越界（INVALID_SOURCE_PATH），${src.errorMessage ?? "已拒绝扫描"}`;
  }
  return `${src.displayName}：${src.errorMessage ?? "读取失败"}`;
}

export function collectAllImportItems(sources: readonly ImportSourcePreview[]): ImportPreviewItem[] { // 展平全部来源下的预览条目列表
  const out: ImportPreviewItem[] = []; // 结果列表
  for (const src of sources) {
    for (const item of src.items) {
      out.push(item); // 保持来源扫描顺序展平
    }
  }
  return out;
}

function resolveDependencyCandidateGroupKey(depId: string, dep: ImportPreviewItem | undefined): string { // 将同一来源账号的多条登录候选归为同一消歧组，防止勾选路由组时自动全勾
  if (depId.startsWith("magpie-login:")) {
    const parts = depId.split(":");
    if (parts.length >= 2) {
      return `login:${parts[0]}:${parts[1]}`; // 如 magpie-login:zcode:* 归入同一 zcode 候选组
    }
  }
  if (dep?.endpointHint) {
    return `endpoint:${dep.sourceId}:${dep.transportOrProtocol}:${dep.endpointHint}`; // 同源同协议同端点的多 Key 候选归入同一组
  }
  return `single:${depId}`; // 独立账号各自成组
}

function partitionRoutingGroupDependencies( // 优先使用预览直出的源成员独立候选集（dependencyGroups）；缺省时回退 dependencyIds 启发式分组（P1-7）
  item: ImportPreviewItem,
  itemById: ReadonlyMap<string, ImportPreviewItem>,
): {
  readonly groups: ReadonlyArray<readonly ImportPreviewItem[]>;
  readonly unknownDepIds: readonly string[];
} {
  if (item.dependencyGroups !== undefined) {
    const groups: ImportPreviewItem[][] = [];
    const unknownDepIds: string[] = [];

    for (const memberGroup of item.dependencyGroups) {
      const resolved: ImportPreviewItem[] = [];
      let hasMissingInMember = false;
      for (const depId of memberGroup.candidateIds) {
        const dep = itemById.get(depId);
        if (!dep) {
          unknownDepIds.push(depId);
          hasMissingInMember = true;
        } else {
          resolved.push(dep);
        }
      }
      if (resolved.length > 0) {
        groups.push(resolved);
      } else if (!hasMissingInMember) {
        // 源成员声明无任何候选账号时，标记为缺失依赖避免被误判为无依赖就绪
        unknownDepIds.push(memberGroup.memberLabel || "缺失成员账号");
      }
    }
    return { groups, unknownDepIds };
  }

  const depIds = item.dependencyIds ?? [];
  const grouped = new Map<string, ImportPreviewItem[]>();
  const unknownDepIds: string[] = [];

  for (const depId of depIds) {
    const dep = itemById.get(depId);
    if (!dep) {
      unknownDepIds.push(depId);
      continue;
    }
    const key = resolveDependencyCandidateGroupKey(depId, dep);
    const bucket = grouped.get(key);
    if (bucket) {
      bucket.push(dep);
    } else {
      grouped.set(key, [dep]);
    }
  }
  return { groups: [...grouped.values()], unknownDepIds };
}

function hasDeclaredRoutingGroupDependencies(item: ImportPreviewItem): boolean {
  return Boolean((item.dependencyGroups && item.dependencyGroups.length > 0) || (item.dependencyIds && item.dependencyIds.length > 0));
}

export function toggleImportItemSelection(params: { // 切换单个导入条目勾选，并执行 routing_group 依赖联动勾选（多候选歧义时不自动全勾）或取消依赖警告
  readonly item: ImportPreviewItem;
  readonly selectedIds: ReadonlySet<string>;
  readonly allItems: readonly ImportPreviewItem[];
}): ToggleImportItemResult {
  const { item, selectedIds, allItems } = params; // 解构入参
  const nextSelectedIds = new Set(selectedIds); // 构造不可变更新副本
  if (!item.selectable) {
    return {
      nextSelectedIds,
      autoSelectedDependencies: [],
      ambiguousCandidateGroups: [],
      missingOrUnselectableDependencies: [],
      missingUnknownDepIds: [],
      dependentGroupConflictNotice: null,
    }; // 不可选条目保持原选择集不变
  }

  const itemById = new Map<string, ImportPreviewItem>(allItems.map((entry) => [entry.itemId, entry])); // 建立 O(1) 条目索引

  if (!nextSelectedIds.has(item.itemId)) {
    nextSelectedIds.add(item.itemId); // 勾选当前条目
    const autoSelectedDependencies: ImportPreviewItem[] = []; // 记录本次自动联动的依赖账号
    const ambiguousCandidateGroups: Array<readonly ImportPreviewItem[]> = []; // 记录存在多选一歧义的候选组
    const missingOrUnselectableDependencies: ImportPreviewItem[] = []; // 记录不可自动勾选的依赖账号
    const missingUnknownDepIds: string[] = []; // 记录扫描列表中缺失的依赖 ID

    if (item.kind === "routing_group" && hasDeclaredRoutingGroupDependencies(item)) {
      const { groups, unknownDepIds } = partitionRoutingGroupDependencies(item, itemById);
      missingUnknownDepIds.push(...unknownDepIds);

      for (const candidates of groups) {
        const usableCandidates = candidates.filter((c) => c.selectable || c.status === "existing");
        if (usableCandidates.length > 1) {
          // 存在多个可用候选账号时（如 2 条 ZCode 登录记录），若用户尚未明确只选 1 个，绝不自动全勾
          const alreadyCheckedUsable = usableCandidates.filter(
            (c) => c.status === "existing" || nextSelectedIds.has(c.itemId),
          );
          if (alreadyCheckedUsable.length !== 1) {
            ambiguousCandidateGroups.push(usableCandidates);
          }
          continue;
        }
        if (usableCandidates.length === 0) {
          missingOrUnselectableDependencies.push(...candidates);
          continue;
        }
        const sole = usableCandidates[0]!;
        if (sole.status === "existing") {
          continue; // 目标已存在于控制中心，无需重复勾选
        }
        if (sole.selectable) {
          if (!nextSelectedIds.has(sole.itemId)) {
            nextSelectedIds.add(sole.itemId); // 仅当唯一候选无歧义时自动同步勾选
            autoSelectedDependencies.push(sole);
          }
        } else {
          missingOrUnselectableDependencies.push(sole);
        }
      }
    }

    return {
      nextSelectedIds,
      autoSelectedDependencies,
      ambiguousCandidateGroups,
      missingOrUnselectableDependencies,
      missingUnknownDepIds,
      dependentGroupConflictNotice: null,
    };
  }

  // 取消勾选逻辑：若某已选 routing_group 依赖当前账号，发出清晰中文提示
  nextSelectedIds.delete(item.itemId);
  const dependentGroups: ImportPreviewItem[] = []; // 收集仍处于勾选态且依赖当前账号的路由组
  for (const candidate of allItems) {
    if (
      candidate.kind === "routing_group" &&
      nextSelectedIds.has(candidate.itemId) &&
      candidate.dependencyIds?.includes(item.itemId)
    ) {
      dependentGroups.push(candidate);
    }
  }

  const dependentGroupConflictNotice =
    dependentGroups.length > 0
      ? `已取消勾选「${item.safeName}」，但已选中的路由组「${dependentGroups.map((g) => g.safeName).join("、")}」依赖该账号（若控制中心尚未存在此账号，提交可能触发 DEPENDENCY_MISSING）。`
      : null;

  return {
    nextSelectedIds,
    autoSelectedDependencies: [],
    ambiguousCandidateGroups: [],
    missingOrUnselectableDependencies: [],
    missingUnknownDepIds: [],
    dependentGroupConflictNotice,
  };
}

export function selectAllVisibleImportItems(params: { // 全选当前可见可导入条目，并仅对无歧义单候选路由组依赖自动补选（多候选歧义组禁止自动全勾）
  readonly visibleItems: readonly ImportPreviewItem[];
  readonly selectedIds: ReadonlySet<string>;
  readonly allItems: readonly ImportPreviewItem[];
}): Set<string> {
  const next = new Set(params.selectedIds); // 复制当前勾选集合
  const itemById = new Map<string, ImportPreviewItem>(params.allItems.map((entry) => [entry.itemId, entry])); // 构造全量条目索引
  for (const item of params.visibleItems) {
    if (!item.selectable) continue; // 跳过不可导入项
    next.add(item.itemId); // 勾选可见条目
    if (item.kind === "routing_group" && hasDeclaredRoutingGroupDependencies(item)) {
      const { groups } = partitionRoutingGroupDependencies(item, itemById);
      for (const candidates of groups) {
        const usable = candidates.filter((c) => c.selectable || c.status === "existing");
        if (usable.length === 1) {
          const sole = usable[0]!;
          if (sole.selectable && sole.status !== "existing") {
            next.add(sole.itemId); // 仅对唯一无歧义依赖自动补选
          }
        }
      }
    }
  }
  return next;
}

export function computeRoutingGroupDependencyHints( // 分析当前已选路由组的依赖完整性与多候选歧义，生成高亮集合与一键同步计数
  selectedIds: ReadonlySet<string>,
  allItems: readonly ImportPreviewItem[],
): RoutingGroupDependencySummary {
  const itemById = new Map<string, ImportPreviewItem>(allItems.map((entry) => [entry.itemId, entry])); // 建立 O(1) 条目索引
  const alerts: RoutingGroupDependencyAlert[] = []; // 告警详情列表
  const unresolvedGroupIds = new Set<string>(); // 未完全满足依赖的路由组集合
  const highlightedMissingDepIds = new Set<string>(); // 需在列表中高亮的依赖条目集合
  const ambiguousCandidateIds = new Set<string>(); // 处于多候选歧义中的账号 ID 集合
  const syncableIdSet = new Set<string>(); // 去重统计可自动补选的无歧义账号数量

  for (const item of allItems) {
    if (item.kind !== "routing_group" || !selectedIds.has(item.itemId) || !hasDeclaredRoutingGroupDependencies(item)) {
      continue; // 仅检测已勾选且声明了依赖的路由组
    }
    const { groups, unknownDepIds } = partitionRoutingGroupDependencies(item, itemById);
    const unselectedSelectableDeps: ImportPreviewItem[] = [];
    const unselectableOrMissingDepIds: string[] = [...unknownDepIds];
    const ambiguousCandidateGroups: Array<readonly ImportPreviewItem[]> = [];

    for (const unknownId of unknownDepIds) {
      highlightedMissingDepIds.add(unknownId);
    }

    for (const candidates of groups) {
      const usable = candidates.filter((c) => c.selectable || c.status === "existing");
      if (usable.length > 1) {
        const selectedUsable = usable.filter((c) => c.status === "existing" || selectedIds.has(c.itemId));
        if (selectedUsable.length !== 1) {
          ambiguousCandidateGroups.push(usable);
          for (const cand of usable) {
            highlightedMissingDepIds.add(cand.itemId);
            ambiguousCandidateIds.add(cand.itemId);
          }
        }
        continue;
      }

      if (usable.length === 0) {
        for (const cand of candidates) {
          highlightedMissingDepIds.add(cand.itemId);
          unselectableOrMissingDepIds.push(cand.itemId);
        }
        continue;
      }

      const sole = usable[0]!;
      if (sole.status === "existing" || selectedIds.has(sole.itemId)) {
        continue; // 已存在控制中心或已同批勾选，视为依赖就绪
      }
      highlightedMissingDepIds.add(sole.itemId); // 标记需要高亮展示的未就绪依赖
      if (sole.selectable) {
        unselectedSelectableDeps.push(sole); // 仅单候选无歧义项允许一键同步
        syncableIdSet.add(sole.itemId);
      } else {
        unselectableOrMissingDepIds.push(sole.itemId);
      }
    }

    if (
      unselectedSelectableDeps.length > 0 ||
      unselectableOrMissingDepIds.length > 0 ||
      ambiguousCandidateGroups.length > 0
    ) {
      unresolvedGroupIds.add(item.itemId); // 标记该路由组当前存在未满足依赖或歧义
      const parts: string[] = []; // 拼接中文原因说明
      if (ambiguousCandidateGroups.length > 0) {
        for (const group of ambiguousCandidateGroups) {
          const selectedCountInGroup = group.filter(
            (c) => c.status === "existing" || selectedIds.has(c.itemId),
          ).length;
          parts.push(
            `存在 ${group.length} 个候选账号（${group.map((d) => d.safeName).join("、")}），请仅勾选 1 个目标账号（当前已选 ${selectedCountInGroup} 个）`,
          );
        }
      }
      if (unselectedSelectableDeps.length > 0) {
        parts.push(`未勾选依赖账号：${unselectedSelectableDeps.map((d) => d.safeName).join("、")}`);
      }
      if (unselectableOrMissingDepIds.length > 0) {
        const labels = unselectableOrMissingDepIds.map((id) => itemById.get(id)?.safeName ?? id);
        parts.push(`不可用或缺失依赖：${labels.join("、")}`);
      }
      alerts.push({
        groupItemId: item.itemId,
        groupName: item.safeName,
        unselectedSelectableDeps,
        unselectableOrMissingDepIds,
        ambiguousCandidateGroups,
        message: `路由组「${item.safeName}」${parts.join("；")}`,
      });
    }
  }

  return {
    alerts,
    unresolvedGroupIds,
    highlightedMissingDepIds,
    ambiguousCandidateIds,
    canAutoSyncCount: syncableIdSet.size,
  };
}

export function formatImportApplyItemCode(code?: ImportApplyItemCode): string | null { // 映射单条目 pcc.import.apply 返回码为全中文说明
  if (!code) return null; // 无错误码返回空
  switch (code) {
    case "CONFLICT_SKIPPED":
      return "名称或别名冲突，已跳过（CONFLICT_SKIPPED）";
    case "DEPENDENCY_MISSING":
      return "依赖的上游账号缺失或未导入（DEPENDENCY_MISSING）";
    case "SOURCE_DRIFT":
      return "源配置在预览后发生漂移，请重新扫描（SOURCE_DRIFT）";
    case "VAULT_WRITE_FAILED":
      return "凭据保险库写入失败（VAULT_WRITE_FAILED）";
    case "CONFIG_WRITE_FAILED":
      return "配置文件写入失败（CONFIG_WRITE_FAILED）";
  }
}

export type ImportApplyBatchErrorCode =
  | "PREVIEW_EXPIRED"
  | "PREVIEW_NOT_FOUND"
  | "SOURCE_DRIFT"
  | "INVALID_SELECTION"
  | "UNKNOWN_ITEM_ID"
  | "INVALID_SOURCE_PATH"
  | "APPLY_WRITE_FAILED";

export function formatImportApplyBatchError(params: { // 格式化批级 pcc.import.apply 失败响应并判定是否需要重新扫描
  readonly code: ImportApplyBatchErrorCode;
  readonly message: string;
  readonly invalidItemIds?: readonly string[];
}): { readonly bannerMessage: string; readonly requiresRescan: boolean; readonly tone: SemanticTone } {
  switch (params.code) {
    case "PREVIEW_EXPIRED":
      return {
        bannerMessage: `预览已过期（PREVIEW_EXPIRED）：${params.message}，请点击「重新扫描」。`,
        requiresRescan: true,
        tone: "danger",
      };
    case "PREVIEW_NOT_FOUND":
      return {
        bannerMessage: `预览会话已失效（PREVIEW_NOT_FOUND）：${params.message}，请点击「重新扫描」。`,
        requiresRescan: true,
        tone: "danger",
      };
    case "SOURCE_DRIFT":
      return {
        bannerMessage: `源配置在预览后发生变化（SOURCE_DRIFT）：${params.message}，请点击「重新扫描」后再次提交。`,
        requiresRescan: true,
        tone: "danger",
      };
    case "UNKNOWN_ITEM_ID": {
      const invalidList = params.invalidItemIds && params.invalidItemIds.length > 0 ? `：${params.invalidItemIds.join("、")}` : "";
      return {
        bannerMessage: `包含无效或已过期条目 ID（UNKNOWN_ITEM_ID${invalidList}），请点击「重新扫描」。`,
        requiresRescan: true,
        tone: "danger",
      };
    }
    case "INVALID_SOURCE_PATH":
      return {
        bannerMessage: `源文件路径安全校验未通过（INVALID_SOURCE_PATH）：${params.message}`,
        requiresRescan: false,
        tone: "danger",
      };
    case "APPLY_WRITE_FAILED":
      return {
        bannerMessage: `导入写入失败（APPLY_WRITE_FAILED）：${params.message}`,
        requiresRescan: false,
        tone: "danger",
      };
    case "INVALID_SELECTION":
      return {
        bannerMessage: `所选条目无效（INVALID_SELECTION）：${params.message}`,
        requiresRescan: false,
        tone: "warning",
      };
  }
}

export function formatRollbackWarnings(warnings?: readonly string[]): string[] { // 将 rollbackWarnings 列表规范化为面向用户的脱敏中文补偿告警
  if (!warnings || warnings.length === 0) return []; // 无回滚告警直接返回空数组
  return warnings.map((raw) => {
    if (raw.startsWith("vault_cleanup_failed:")) {
      const target = raw.slice("vault_cleanup_failed:".length); // 提取脱敏逻辑键
      return `凭据回滚清理残余告警（${target}）：配置文件写入回滚后，对应 Vault 凭据未能自动清除，请核查后手动删除。`;
    }
    return `回滚补偿告警：${raw}`; // 其他告警原文兜底展示
  });
}

/**
 * 快速导入关键词筛选纯函数：支持按标题/名称、来源、协议、模型、端点 URL、命令与详情检索（多词空格分词全部命中）。
 */
export function filterQuickImportItems(
  items: readonly ImportPreviewItem[],
  query: string,
): ImportPreviewItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];

  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [...items];

  return items.filter((item) => {
    const searchFields: string[] = [
      item.safeName,
      item.itemId,
      item.sourceId,
      item.transportOrProtocol,
      getImportItemKindLabel(item.kind),
    ];
    if (item.endpointHint) searchFields.push(item.endpointHint);
    if (item.detailNote) searchFields.push(item.detailNote);
    if (item.modelMetadata && item.modelMetadata.length > 0) {
      for (const meta of item.modelMetadata) {
        searchFields.push(meta.id);
        if (meta.displayName) searchFields.push(meta.displayName);
      }
    }
    const skipLabel = formatImportSkipCodeLabel(item.skipCode);
    if (skipLabel) searchFields.push(skipLabel);

    const haystack = searchFields.join(" ").toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

function formatSingleImportModelMetadata(meta: QuickImportModelMetaEntry): string { // 精简拼装单模型元数据：始终保留模型 ID，仅展示有效限值/能力，剔除「未提供」噪音
  const parts: string[] = [];
  if (meta.displayName && meta.displayName.trim() && meta.displayName.trim() !== meta.id) {
    parts.push(meta.displayName.trim());
  }
  if (typeof meta.contextWindow === "number" && Number.isSafeInteger(meta.contextWindow) && meta.contextWindow > 0) {
    parts.push(`上下文 ${formatTokenLimit(meta.contextWindow)}`);
  }
  if (typeof meta.maxInputTokens === "number" && Number.isSafeInteger(meta.maxInputTokens) && meta.maxInputTokens > 0) {
    parts.push(`输入 ${formatTokenLimit(meta.maxInputTokens)}`);
  }
  if (typeof meta.maxOutputTokens === "number" && Number.isSafeInteger(meta.maxOutputTokens) && meta.maxOutputTokens > 0) {
    parts.push(`输出 ${formatTokenLimit(meta.maxOutputTokens)}`);
  }
  const capLabel = formatModelCapabilities(meta.capabilities);
  if (capLabel && capLabel !== "未提供") {
    parts.push(capLabel);
  }
  return parts.length > 0 ? `${meta.id}（${parts.join(" · ")}）` : meta.id;
}

/**
 * 格式化 QuickImport Provider 候选条目的精简模型元数据摘要：
 * 保留逐模型 ID 与有效限值（兼容 E2E 断言如 gemini-2.5-pro / 输入 1M），彻底剔除满屏「未提供」噪音。
 */
export function formatQuickImportModelMetadata(
  entries: readonly QuickImportModelMetaEntry[] | undefined | null,
  maxVisible = 3,
): string | null {
  if (!entries || entries.length === 0) return null;
  const limit = Math.max(1, Math.floor(maxVisible));
  const shown = entries.slice(0, limit).map(formatSingleImportModelMetadata);
  const rest = entries.length - shown.length;
  return rest > 0 ? `${shown.join("；")} 等 ${entries.length} 个模型` : shown.join("；");
}

/**
 * 将当前可见条目按来源工具分组（保持扫描来源顺序，自动统计可选数与已选数，供 Step 2 折叠视图展示）。
 */
export function groupQuickImportItemsBySource(
  visibleItems: readonly ImportPreviewItem[],
  sources: readonly ImportSourcePreview[],
  selectedIds: ReadonlySet<string>,
): QuickImportSourceGroup[] {
  const bucketMap = new Map<ImportSourceId, ImportPreviewItem[]>();
  for (const item of visibleItems) {
    const bucket = bucketMap.get(item.sourceId);
    if (bucket) {
      bucket.push(item);
    } else {
      bucketMap.set(item.sourceId, [item]);
    }
  }

  const groups: QuickImportSourceGroup[] = [];
  const handledSourceIds = new Set<ImportSourceId>();
  for (const src of sources) {
    const items = bucketMap.get(src.sourceId);
    if (!items || items.length === 0) continue;
    handledSourceIds.add(src.sourceId);
    let selectableCount = 0;
    let selectedCount = 0;
    for (const item of items) {
      if (item.selectable) selectableCount += 1;
      if (selectedIds.has(item.itemId)) selectedCount += 1;
    }
    groups.push({
      sourceId: src.sourceId,
      displayName: src.displayName,
      fileDisplayHint: src.fileDisplayHint,
      status: src.status,
      items,
      selectableCount,
      selectedCount,
    });
  }

  for (const [sourceId, items] of bucketMap.entries()) {
    if (handledSourceIds.has(sourceId) || items.length === 0) continue;
    let selectableCount = 0;
    let selectedCount = 0;
    for (const item of items) {
      if (item.selectable) selectableCount += 1;
      if (selectedIds.has(item.itemId)) selectedCount += 1;
    }
    groups.push({
      sourceId,
      displayName: sourceId,
      fileDisplayHint: "",
      status: "ready",
      items,
      selectableCount,
      selectedCount,
    });
  }

  return groups;
}

/**
 * 切换单个来源分组的折叠/展开态（不可变返回新集合）。
 */
export function toggleCollapsedSourceGroup(
  collapsedIds: ReadonlySet<ImportSourceId>,
  sourceId: ImportSourceId,
): Set<ImportSourceId> {
  const next = new Set(collapsedIds);
  if (next.has(sourceId)) {
    next.delete(sourceId);
  } else {
    next.add(sourceId);
  }
  return next;
}

/**
 * 判断当前可见来源分组是否已全部折叠。
 */
export function areAllSourceGroupsCollapsed(
  groups: readonly QuickImportSourceGroup[],
  collapsedIds: ReadonlySet<ImportSourceId>,
): boolean {
  if (groups.length === 0) return false;
  return groups.every((group) => collapsedIds.has(group.sourceId));
}

/**
 * 一键全展 / 一键全收当前所有可见来源分组。
 */
export function toggleAllSourceGroupsCollapsed(
  groups: readonly QuickImportSourceGroup[],
  collapsedIds: ReadonlySet<ImportSourceId>,
): Set<ImportSourceId> {
  if (areAllSourceGroupsCollapsed(groups, collapsedIds)) {
    return new Set<ImportSourceId>();
  }
  return new Set<ImportSourceId>(groups.map((group) => group.sourceId));
}

/**
 * 切换 Step 1 中某个扫描来源的启用/排除状态（仅影响本轮筛选视图，不修改本地源文件）。
 */
export function toggleDisabledImportSource(
  disabledIds: ReadonlySet<ImportSourceId>,
  sourceId: ImportSourceId,
): Set<ImportSourceId> {
  const next = new Set(disabledIds);
  if (next.has(sourceId)) {
    next.delete(sourceId);
  } else {
    next.add(sourceId);
  }
  return next;
}
