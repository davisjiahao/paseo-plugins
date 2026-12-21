import { getMcpStatusMeta, type SemanticTone, type StatusBadgeMeta } from "../../shell/tokens"; // 引入共享 MCP 全中文五态状态映射与语义色调
import {
  makeMcpPolicyDraftKey,
  parseDisabledToolsText,
  type McpEndpointItemView,
  type McpServerItemView,
} from "./mcp-tab-state"; // 引入既有 MCP 视图类型与草稿键/逗号解析工具，保持并发状态机单一权威

// 改动原因：新增 McpTab 纯 TypeScript 辅助函数集；业务背景：支撑端点策略行默认折叠、toolNames 可视化工具勾选芯片矩阵与搜索、保留缓存外历史未知禁用工具、手动补充混合合并去重、缺失 toolNames 自动降级及删除二次确认受影响端点汇总（T05a）；影响范围：client/tabs/mcp/

export interface McpToolMatrixModel { // 单个端点上游策略行展开后的工具矩阵视图模型
  readonly hasCachedTools: boolean; // 后端是否返回非空 toolNames 缓存列表
  readonly allKnownTools: readonly string[]; // 去重保序后的全部缓存工具名
  readonly filteredKnownTools: readonly string[]; // 经搜索关键词过滤后的可见工具芯片列表
  readonly disabledSet: ReadonlySet<string>; // 当前草稿中的全部禁用工具集合
  readonly enabledKnownTools: readonly string[]; // 当前处于启用（勾选）状态的缓存工具列表
  readonly disabledKnownTools: readonly string[]; // 当前处于禁用（取消勾选）状态的缓存工具列表
  readonly preservedUnknownTools: readonly string[]; // 保存在策略中但不在当前 toolNames 缓存里的历史/手动工具名
  readonly totalDisabledCount: number; // 当前禁用工具总数（含已知与未知）
}

export function createInitialExpandedMcpPolicies(): ReadonlySet<string> { // 创建初始策略展开集合（空集合保证全部策略行默认折叠）
  return new Set<string>(); // 默认所有端点上游策略行收起，避免展开过多工具芯片矩阵撑长页面
}

export function isMcpPolicyExpanded( // 判断指定端点与上游的策略行当前是否处于展开态
  expandedKeys: ReadonlySet<string>,
  agentId: string,
  serverId: string,
): boolean {
  return expandedKeys.has(makeMcpPolicyDraftKey(agentId, serverId)); // 复用 agentId:serverId 唯一键读取展开状态
}

export function toggleMcpPolicyExpanded( // 不可变切换指定策略行的展开或折叠状态
  expandedKeys: ReadonlySet<string>,
  agentId: string,
  serverId: string,
): Set<string> {
  const key = makeMcpPolicyDraftKey(agentId, serverId); // 构造唯一策略行键
  const next = new Set(expandedKeys); // 复制现有集合保持状态不可变
  if (next.has(key)) { // 已展开则收起
    next.delete(key);
  } else { // 已折叠则展开
    next.add(key);
  }
  return next; // 返回更新后的集合实例
}

export function deduplicateToolNames(names: readonly string[]): string[] { // 去重保序规整工具名列表
  const seen = new Set<string>(); // 记录已保留的工具名
  const result: string[] = []; // 保序结果数组
  for (const item of names) { // 顺序遍历原始工具名
    const trimmed = item.trim(); // 清理首尾空白
    if (!trimmed || seen.has(trimmed)) continue; // 忽略空串与重复项
    seen.add(trimmed); // 标记已收录
    result.push(trimmed); // 追加到结果列表
  }
  return result; // 返回干净去重的工具名列表
}

export function filterMcpToolNames( // 按关键词不区分大小写过滤缓存工具名并去重保序
  toolNames: readonly string[],
  rawQuery: string,
): string[] {
  const uniqueTools = deduplicateToolNames(toolNames); // 先对原始工具清单去重保序
  const query = rawQuery.trim().toLowerCase(); // 忽略首尾空格并统一小写
  if (!query) return uniqueTools; // 空搜索返回全部工具
  return uniqueTools.filter((name) => name.toLowerCase().includes(query)); // 子串匹配保留命中项
}

export function buildMcpToolMatrixModel(params: { // 构造工具勾选矩阵与未知历史工具保留模型
  readonly toolNames?: readonly string[];
  readonly disabledRawText: string;
  readonly searchQuery?: string;
}): McpToolMatrixModel {
  const allKnownTools = Array.isArray(params.toolNames) ? deduplicateToolNames(params.toolNames) : []; // 规整服务端透出的工具缓存
  const hasCachedTools = allKnownTools.length > 0; // 仅非空数组才启用可视化芯片矩阵，否则降级手动输入
  const knownSet = new Set(allKnownTools); // 构造 O(1) 查找集合
  const allDisabled = parseDisabledToolsText(params.disabledRawText); // 解析当前策略草稿的全部禁用工具
  const disabledSet = new Set(allDisabled); // 转为只读判定集合
  const enabledKnownTools = allKnownTools.filter((name) => !disabledSet.has(name)); // 未在禁用集中的缓存工具视为启用（已勾选）
  const disabledKnownTools = allKnownTools.filter((name) => disabledSet.has(name)); // 在禁用集中的缓存工具视为禁用（未勾选）
  const preservedUnknownTools = allDisabled.filter((name) => !knownSet.has(name)); // 保留已保存但不在当前 toolNames 缓存内的未知历史工具
  const filteredKnownTools = filterMcpToolNames(allKnownTools, params.searchQuery ?? ""); // 应用芯片矩阵搜索词过滤

  return {
    hasCachedTools,
    allKnownTools,
    filteredKnownTools,
    disabledSet,
    enabledKnownTools,
    disabledKnownTools,
    preservedUnknownTools,
    totalDisabledCount: allDisabled.length,
  };
}

export function toggleMcpToolEnabledInDraft(params: { // 在草稿字符串中切换单个工具启用/禁用态，严格保留其他工具与未知历史工具
  readonly knownToolNames?: readonly string[];
  readonly currentDisabledRawText: string;
  readonly toolName: string;
  readonly enabled: boolean;
}): string {
  const target = params.toolName.trim(); // 规整目标工具名
  const current = parseDisabledToolsText(params.currentDisabledRawText); // 解析现有全部禁用工具（含未知历史条目）
  if (!target) return current.join(", "); // 空工具名直接原样返回
  if (params.enabled) { // 勾选工具（启用）-> 仅从禁用列表中移除该工具，保留其余已知与未知工具
    return current.filter((item) => item !== target).join(", ");
  }
  if (current.includes(target)) { // 取消勾选（禁用）-> 已存在时不重复追加
    return current.join(", ");
  }
  return [...current, target].join(", "); // 追加到禁用列表末尾并保留全部既有历史条目
}

export function mergeMcpDisabledTools(params: { // 合并芯片禁用项与手动补充逗号输入并去重保序
  readonly knownDisabledTools: readonly string[];
  readonly manualRawText: string;
}): string[] {
  const fromChips = deduplicateToolNames(params.knownDisabledTools); // 规整芯片矩阵取消勾选产生的禁用工具
  const fromManual = parseDisabledToolsText(params.manualRawText); // 解析手动补充输入（自动跳过空项与内部重复）
  return deduplicateToolNames([...fromChips, ...fromManual]); // 合并两侧条目并统一去重保序
}

export function stripToolFromManualText( // 当用户在芯片矩阵重新启用工具时，同步从手动补充文本框中剔除该同名项
  manualRawText: string,
  toolName: string,
): string {
  const target = toolName.trim(); // 规整待剔除工具名
  const remaining = parseDisabledToolsText(manualRawText).filter((item) => item !== target); // 保留其他手动补充条目
  return remaining.join(", "); // 拼接回规整逗号字符串
}

export function findAffectedMcpEndpoints( // 汇总删除某上游前仍启用的受影响端点标签列表
  serverId: string,
  endpoints: readonly McpEndpointItemView[],
): string[] {
  const affected: string[] = []; // 受影响端点可读列表
  for (const ep of endpoints) { // 遍历全部受管端点
    const policy = ep.serverPolicies.find((item) => item.serverId === serverId); // 查找该上游策略
    if (policy?.enabled) { // 仅收集当前处于已分配启用状态的端点
      affected.push(`/mcp/${ep.agentId} (${ep.mode})`);
    }
  }
  return affected; // 供 ConfirmModal 列出影响面
}

export function getMcpServerStatusBadge(status: McpServerItemView["status"]): StatusBadgeMeta { // 获取 MCP 五态全中文徽标元数据
  return getMcpStatusMeta(status); // 统一委托给 tokens.ts，保证全站文案与语义色一致
}

export type McpServerFilterKey =
  | "all"
  | "ready"
  | "issue"
  | "magpie3425"
  | "needsCredentials"
  | "disabled"; // 上游 MCP 列表筛选胶囊键

export interface McpServerFilterOption { // 上游列表筛选胶囊选项定义
  readonly key: McpServerFilterKey;
  readonly label: string;
}

export const MCP_SERVER_FILTER_OPTIONS: readonly McpServerFilterOption[] = [
  { key: "all", label: "全部" },
  { key: "ready", label: "健康" },
  { key: "issue", label: "异常" },
  { key: "magpie3425", label: "依赖 3425" },
  { key: "needsCredentials", label: "待补凭据" },
  { key: "disabled", label: "已禁用" },
];

export interface McpServerFilterParams { // 上游列表搜索与筛选入参
  readonly query?: string;
  readonly filter?: McpServerFilterKey;
}

export interface McpBudgetVisual { // 顶部上下文预算进度条可视化视图模型
  readonly ratio: number;
  readonly percent: number;
  readonly tone: SemanticTone;
  readonly formattedBytes: string;
  readonly formattedLimit: string;
}

/**
 * 判定 MCP 上游是否处于冷启动尚未尝试建连的「待连接」态（不视为故障，向后兼容旧夹具）。
 */
export function isMcpServerColdStandby(server: McpServerItemView): boolean {
  return (
    server.enabled &&
    server.status === "offline" &&
    server.lazyStandby === true &&
    !server.lastError &&
    !server.needsCredentials
  );
}

/**
 * 获取上游卡片展示用状态胶囊（冷启动待连接显中性「待连接」，其余委托五态映射）。
 */
export function getMcpServerDisplayStatusBadge(server: McpServerItemView): StatusBadgeMeta {
  if (isMcpServerColdStandby(server)) {
    return { label: "待连接", tone: "muted" };
  }
  return getMcpServerStatusBadge(server.status);
}

/**
 * 判定 MCP 上游是否处于运行故障/降级状态（用于筛选与异常置顶）。
 */
export function isMcpServerIssue(server: McpServerItemView): boolean {
  if (isMcpServerColdStandby(server)) return false;
  return server.status === "offline" || server.status === "degraded" || Boolean(server.lastError);
}

/**
 * 计算上游排障排序权重：异常(0) > 待补凭据(1) > 依赖 Magpie 3425(2) > 连接中(3) > 健康(4) > 待连接(5) > 已禁用(6)。
 */
export function getMcpServerPriority(server: McpServerItemView): number {
  if (isMcpServerIssue(server)) return 0;
  if (server.needsCredentials) return 1;
  if (server.dependsOnMagpie) return 2;
  if (server.status === "connecting") return 3;
  if (server.status === "ready") return 4;
  if (isMcpServerColdStandby(server)) return 5;
  return 6;
}

/**
 * 统计各筛选胶囊对应的上游数量（基于完整列表，供工具栏徽标展示）。
 */
export function computeMcpServerFilterCounts(
  servers: readonly McpServerItemView[],
): Record<McpServerFilterKey, number> {
  const counts: Record<McpServerFilterKey, number> = {
    all: servers.length,
    ready: 0,
    issue: 0,
    magpie3425: 0,
    needsCredentials: 0,
    disabled: 0,
  };
  for (const server of servers) {
    if (server.status === "ready") counts.ready += 1;
    if (isMcpServerIssue(server)) counts.issue += 1;
    if (server.dependsOnMagpie) counts.magpie3425 += 1;
    if (server.needsCredentials) counts.needsCredentials += 1;
    if (server.status === "disabled" || !server.enabled) counts.disabled += 1;
  }
  return counts;
}

function matchesMcpServerQuery(server: McpServerItemView, normalizedQuery: string): boolean { // 按名称、ID、URL、命令、传输协议与缓存工具名模糊匹配
  if (!normalizedQuery) return true;
  if (server.name.toLowerCase().includes(normalizedQuery)) return true;
  if (server.serverId.toLowerCase().includes(normalizedQuery)) return true;
  if (server.transport.toLowerCase().includes(normalizedQuery)) return true;
  if (server.url && server.url.toLowerCase().includes(normalizedQuery)) return true;
  if (server.command && server.command.toLowerCase().includes(normalizedQuery)) return true;
  if (server.toolNames?.some((tool) => tool.toLowerCase().includes(normalizedQuery))) return true;
  return false;
}

function matchesMcpServerFilter(server: McpServerItemView, filter: McpServerFilterKey): boolean { // 按选中的状态/依赖胶囊过滤
  switch (filter) {
    case "ready":
      return server.status === "ready";
    case "issue":
      return isMcpServerIssue(server);
    case "magpie3425":
      return server.dependsOnMagpie;
    case "needsCredentials":
      return Boolean(server.needsCredentials);
    case "disabled":
      return server.status === "disabled" || !server.enabled;
    default:
      return true;
  }
}

/**
 * 按关键词与状态/依赖胶囊筛选托管上游，并将异常/待补凭据/依赖 3425 上游稳定置顶（不修改入参数组）。
 */
export function filterAndSortMcpServers(
  servers: readonly McpServerItemView[],
  params: McpServerFilterParams = {},
): McpServerItemView[] {
  const normalizedQuery = (params.query ?? "").trim().toLowerCase();
  const filter = params.filter ?? "all";

  return servers
    .map((server, index) => ({ server, index, priority: getMcpServerPriority(server) }))
    .filter(
      ({ server }) =>
        matchesMcpServerFilter(server, filter) && matchesMcpServerQuery(server, normalizedQuery),
    )
    .sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.index - b.index))
    .map(({ server }) => server);
}

/**
 * 格式化字节量为易读展示串（< 1 KB 显示 B，否则显示 1 位小数 KB）。
 */
export function formatMcpByteSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${Math.round(safe)} B`;
  const kb = safe / 1024;
  return `${kb % 1 === 0 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
}

/**
 * 计算 MCP 上下文预算进度条比例与平滑变色语义（正常绿 -> >=75% 黄 -> 超限红）。
 */
export function computeMcpBudgetVisual(
  utf8Bytes: number,
  limitBytes: number,
  overBudget: boolean,
): McpBudgetVisual {
  const safeLimit = limitBytes > 0 ? limitBytes : 1;
  const rawRatio = Math.max(0, utf8Bytes / safeLimit);
  const clampedRatio = Math.min(1, rawRatio);
  const tone: SemanticTone =
    overBudget || rawRatio >= 1 ? "danger" : rawRatio >= 0.75 ? "warning" : "success";
  return {
    ratio: clampedRatio,
    percent: Math.round(rawRatio * 100),
    tone,
    formattedBytes: formatMcpByteSize(utf8Bytes),
    formattedLimit: formatMcpByteSize(safeLimit),
  };
}

// ==================== P2b：Magpie 导入弹窗关键词搜索与逐条勾选纯函数 ====================

export interface MagpieSelectableItemLike { // Magpie 预览条目最小可筛选/可勾选字段集
  readonly serverId: string;
  readonly name: string;
  readonly transport?: "stdio" | "http" | "sse";
  readonly valid: boolean;
  readonly conflict: boolean;
  readonly dependsOnMagpie: boolean;
  readonly warning?: string;
}

export interface MagpieSelectionSummary { // Magpie 逐条勾选计数与待提交 serverId 清单
  readonly totalValidCount: number; // 全部有效可导入条目数
  readonly visibleValidCount: number; // 当前搜索可见范围内的有效条目数
  readonly selectedCount: number; // 已勾选的有效条目数
  readonly allVisibleValidSelected: boolean; // 当前可见有效项是否已全选
  readonly selectedServerIds: string[]; // 按预览顺序归集的待导入 serverId 列表
}

/**
 * 按关键词不区分大小写过滤 Magpie 预览条目（匹配 name / serverId / transport / warning）。
 */
export function filterMagpiePreviewItems<T extends MagpieSelectableItemLike>(
  items: readonly T[],
  rawQuery: string,
): T[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [...items];
  return items.filter((item) => {
    if (item.name.toLowerCase().includes(query)) return true;
    if (item.serverId.toLowerCase().includes(query)) return true;
    if (item.transport && item.transport.toLowerCase().includes(query)) return true;
    if (item.warning && item.warning.toLowerCase().includes(query)) return true;
    return false;
  });
}

/**
 * 默认全选全部有效可导入条目（确保既有 E2E 零改动通过）。
 */
export function createDefaultSelectedMagpieServerIds(
  items: readonly MagpieSelectableItemLike[],
): Set<string> {
  const selected = new Set<string>();
  for (const item of items) {
    if (item.valid) {
      selected.add(item.serverId);
    }
  }
  return selected;
}

/**
 * 不可变切换单条有效 Magpie 条目的勾选状态（无效坏项禁止勾选）。
 */
export function toggleMagpieItemSelection(
  selectedIds: ReadonlySet<string>,
  item: Pick<MagpieSelectableItemLike, "serverId" | "valid">,
): Set<string> {
  const next = new Set(selectedIds);
  if (!item.valid) {
    next.delete(item.serverId);
    return next;
  }
  if (next.has(item.serverId)) {
    next.delete(item.serverId);
  } else {
    next.add(item.serverId);
  }
  return next;
}

/**
 * 将当前搜索可见范围内的全部有效条目并入已选集合（保留视野外既有勾选）。
 */
export function selectAllVisibleMagpieItems(
  selectedIds: ReadonlySet<string>,
  visibleItems: readonly MagpieSelectableItemLike[],
): Set<string> {
  const next = new Set(selectedIds);
  for (const item of visibleItems) {
    if (item.valid) {
      next.add(item.serverId);
    }
  }
  return next;
}

/**
 * 汇总 Magpie 勾选计数与保序去重的 selectedServerIds（过滤无效或已不存在的 serverId）。
 */
export function computeMagpieSelectionSummary(
  allItems: readonly MagpieSelectableItemLike[],
  visibleItems: readonly MagpieSelectableItemLike[],
  selectedIds: ReadonlySet<string>,
): MagpieSelectionSummary {
  const selectedServerIds: string[] = [];
  const seen = new Set<string>();
  let totalValidCount = 0;

  for (const item of allItems) {
    if (!item.valid) continue;
    totalValidCount += 1;
    if (selectedIds.has(item.serverId) && !seen.has(item.serverId)) {
      seen.add(item.serverId);
      selectedServerIds.push(item.serverId);
    }
  }

  let visibleValidCount = 0;
  let visibleSelectedCount = 0;
  for (const item of visibleItems) {
    if (!item.valid) continue;
    visibleValidCount += 1;
    if (seen.has(item.serverId)) {
      visibleSelectedCount += 1;
    }
  }

  return {
    totalValidCount,
    visibleValidCount,
    selectedCount: selectedServerIds.length,
    allVisibleValidSelected: visibleValidCount > 0 && visibleSelectedCount === visibleValidCount,
    selectedServerIds,
  };
}
