import { getMcpStatusMeta, type StatusBadgeMeta } from "../../shell/tokens"; // 引入共享 MCP 全中文五态状态映射与语义色调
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
