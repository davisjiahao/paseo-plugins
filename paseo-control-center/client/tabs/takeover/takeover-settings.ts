import type {
  McpEndpointViewSchema,
  McpServerViewSchema,
  ProviderModelMetadata,
  RoutingGroupViewSchema,
  UpstreamAccountViewSchema,
} from "../../../shared/rpc"; // 引入既有上游账号、路由组与 MCP（含 endpoints 授权）视图契约
import {
  AGY_UNSUPPORTED_PROTOCOL_EFFORT_MESSAGE,
  formatAgyUnroutableModelMessage,
  isAgyEffortProtocolSupported,
  resolveAgyRequestModel,
  resolveCatalogRoutesForModel,
} from "../../../shared/agy-routing";
import type { ManagedTargetId, TakeoverDimension, TakeoverSettings, TargetInspection } from "../../../shared/types"; // 直接复用 shared/types 冻结的受管目标、维度与 TakeoverSettings 契约
import type { z } from "zod"; // 仅作类型推导使用，无运行时开销
import { getTargetStatusMeta, type SemanticTone } from "../../shell/tokens"; // 引入全中文状态映射与语义色
import {
  buildAccountModelDisplayRows,
  getAccountDisplayMetadata,
  groupAccountsByVendor,
} from "../providers/providers-grouping"; // 复用「模型与路由」真实聚合账号分组与跨协议模型行合并逻辑（只读导入）

// 改动原因：落地 6+1 工具接管主从配置页纯逻辑层（对齐 shared/types.ts 的 TakeoverSettings 契约、复用 providers-grouping 跨协议聚合去重、对齐后端原生角色/档位能力边界、Profile/工具草稿隔离与增量变更构造）；影响范围：client/tabs/takeover/、client/shell/

export type UpstreamAccountView = z.infer<typeof UpstreamAccountViewSchema>; // 复用 shared/rpc 账号视图类型
export type RoutingGroupView = z.infer<typeof RoutingGroupViewSchema>; // 复用 shared/rpc 路由组视图类型
export type McpServerView = z.infer<typeof McpServerViewSchema>; // 复用 shared/rpc MCP 服务视图类型
export type McpEndpointView = z.infer<typeof McpEndpointViewSchema>; // 复用 shared/rpc MCP 端点授权视图类型

export type { TakeoverSettings }; // 重新导出共享 TakeoverSettings 契约
export type TakeoverRoleSetting = NonNullable<TakeoverSettings["roles"]>[string]; // 单个角色模型与可选推理档位
export type TakeoverTargetId = ManagedTargetId; // 直接复用包含 hermes 的 7 目标联合类型
export type ExtendedTargetInspection = TargetInspection; // 直接复用含 settings 与 profiles 的 TargetInspection 共享契约

export type TakeoverProtocol = "openai_chat" | "openai_responses" | "anthropic_messages"; // Pi / OpenCode 独立协议白名单

export const TAKEOVER_PROTOCOL_OPTIONS: ReadonlyArray<{
  readonly id: TakeoverProtocol;
  readonly label: string;
}> = [
  { id: "openai_chat", label: "OpenAI Chat" },
  { id: "openai_responses", label: "OpenAI Responses" },
  { id: "anthropic_messages", label: "Anthropic Messages" },
];

export const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const; // 标准小写推理强度全集顺序
export type StandardEffortLevel = (typeof EFFORT_ORDER)[number];

export const AGY_PROFILE_NAME = "pcc-work"; // AGY 独立启动配置目录名
export const AGY_LAUNCHER_COMMAND = 'bash "$HOME/.paseo/agy-profiles/pcc-work/agy-pcc"'; // 约定的 AGY 独立启动器统一命令

export interface TakeoverRoleSpec { // 单个工具的角色槽位元数据（严格反映后端原生支持边界）
  readonly key: string;
  readonly label: string;
  readonly configPathHint: string;
  readonly nativeSupported: boolean; // false 表示工具原生配置不支持该角色，界面仅明确标注且禁止保存写入
  readonly unsupportedReason?: string; // 无原生支持时的明确中文说明
  readonly supportsEffort: boolean; // false 表示该角色无原生独立 effort 字段，界面明确标注且绝不提交 effort
  readonly effortUnsupportedReason?: string; // 不支持独立 effort 时的说明
}

export interface TakeoverToolSpec { // 受管工具 UI 能力声明（严格对齐共同接口约定）
  readonly id: TakeoverTargetId;
  readonly shortName: string;
  readonly fullName: string;
  readonly icon: string;
  readonly supportedEfforts: readonly StandardEffortLevel[];
  readonly effortHint: string;
  readonly supportsProtocol: boolean;
  readonly supportsIsolatedLaunch: boolean;
  readonly supportsProfiles: boolean;
  readonly supportsMcpSelection: boolean;
  readonly roleSectionTitle: string;
  readonly roles: readonly TakeoverRoleSpec[];
}

export const TAKEOVER_TOOL_ORDER: readonly TakeoverTargetId[] = [ // 主从列表默认展示顺序（保留 Paseo）
  "codex",
  "agy",
  "pi",
  "opencode",
  "claude",
  "hermes",
  "paseo",
];

export const TAKEOVER_TOOL_SPECS: Readonly<Record<TakeoverTargetId, TakeoverToolSpec>> = {
  codex: {
    id: "codex",
    shortName: "Codex",
    fullName: "Codex CLI",
    icon: "Terminal",
    supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], // 对齐 server/core/adapters/codex.ts 实测原生 6 档（不含 max）
    effortHint: "支持 none / minimal / low / medium / high / xhigh，按模型能力取交集",
    supportsProtocol: false,
    supportsIsolatedLaunch: false,
    supportsProfiles: false,
    supportsMcpSelection: false,
    roleSectionTitle: "按用途分配模型",
    roles: [
      {
        key: "subagent",
        label: "子 Agent 模型",
        configPathHint: "agents.default.model",
        nativeSupported: true,
        supportsEffort: true,
      },
      {
        key: "compact",
        label: "压缩模型",
        configPathHint: "原生无独立键",
        nativeSupported: false,
        unsupportedReason: "Codex 原生 config.toml 不支持独立压缩模型，无法保存写入",
        supportsEffort: false,
      },
    ],
  },
  agy: {
    id: "agy",
    shortName: "AGY",
    fullName: "Antigravity CLI (AGY)",
    icon: "Sparkles",
    supportedEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    effortHint: "仅在独立启动器生效，保留原 Google 登录与终端环境",
    supportsProtocol: false,
    supportsIsolatedLaunch: true,
    supportsProfiles: false,
    supportsMcpSelection: false,
    roleSectionTitle: "按用途分配模型",
    roles: [
      {
        key: "subagent",
        label: "子模型 (Subagent)",
        configPathHint: "原生无独立键",
        nativeSupported: false,
        unsupportedReason: "AGY 原生启动器不支持单独指定子模型",
        supportsEffort: false,
      },
      {
        key: "vision",
        label: "多模态辅助",
        configPathHint: "原生无独立键",
        nativeSupported: false,
        unsupportedReason: "AGY 原生启动器不支持单独指定视觉模型",
        supportsEffort: false,
      },
    ],
  },
  pi: {
    id: "pi",
    shortName: "Pi",
    fullName: "Pi Agent",
    icon: "Cpu",
    supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"], // 对齐 server/core/adapters/pi.ts（none -> off）
    effortHint: "支持思考档位与独立上游协议配置",
    supportsProtocol: true,
    supportsIsolatedLaunch: false,
    supportsProfiles: false,
    supportsMcpSelection: false,
    roleSectionTitle: "按用途分配模型",
    roles: [
      {
        key: "submodel",
        label: "子模型",
        configPathHint: "原生无独立键",
        nativeSupported: false,
        unsupportedReason: "Pi 原生 settings.json 不支持独立子模型，无法保存写入",
        supportsEffort: false,
      },
    ],
  },
  opencode: {
    id: "opencode",
    shortName: "OpenCode",
    fullName: "OpenCode CLI",
    icon: "Code2",
    supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"], // 对齐 server/core/adapters/opencode.ts
    effortHint: "支持主模型 variants 推理档位与独立上游协议配置",
    supportsProtocol: true,
    supportsIsolatedLaunch: false,
    supportsProfiles: false,
    supportsMcpSelection: false,
    roleSectionTitle: "按用途分配模型",
    roles: [
      {
        key: "small",
        label: "小模型 (small_model)",
        configPathHint: "small_model",
        nativeSupported: true,
        supportsEffort: false,
        effortUnsupportedReason: "OpenCode 原生不支持为 small_model 单独设置激活档位",
      },
    ],
  },
  claude: {
    id: "claude",
    shortName: "Claude Code",
    fullName: "Claude Code (CC)",
    icon: "Bot",
    supportedEfforts: ["low", "medium", "high", "max"], // 对齐 server/core/adapters/claude.ts 实测 4 档
    effortHint: "支持全局 effortLevel、系列默认模型映射与子 Agent 独立强度",
    supportsProtocol: false,
    supportsIsolatedLaunch: false,
    supportsProfiles: false,
    supportsMcpSelection: false,
    roleSectionTitle: "系列模型与子 Agent",
    roles: [
      {
        key: "opus",
        label: "Opus 档位",
        configPathHint: "ANTHROPIC_DEFAULT_OPUS_MODEL",
        nativeSupported: true,
        supportsEffort: false,
        effortUnsupportedReason: "原生不支持分系列独立强度，跟随全局 effortLevel",
      },
      {
        key: "sonnet",
        label: "Sonnet 档位",
        configPathHint: "ANTHROPIC_DEFAULT_SONNET_MODEL",
        nativeSupported: true,
        supportsEffort: false,
        effortUnsupportedReason: "原生不支持分系列独立强度，跟随全局 effortLevel",
      },
      {
        key: "haiku",
        label: "Haiku 档位",
        configPathHint: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        nativeSupported: true,
        supportsEffort: false,
        effortUnsupportedReason: "原生不支持分系列独立强度，跟随全局 effortLevel",
      },
      {
        key: "fable",
        label: "Fable 档位",
        configPathHint: "ANTHROPIC_DEFAULT_FABLE_MODEL",
        nativeSupported: true,
        supportsEffort: false,
        effortUnsupportedReason: "原生不支持分系列独立强度，跟随全局 effortLevel",
      },
      {
        key: "subagent",
        label: "子 Agent 模型",
        configPathHint: "CLAUDE_CODE_SUBAGENT_MODEL",
        nativeSupported: true,
        supportsEffort: true, // 原生支持 CLAUDE_CODE_SUBAGENT_EFFORT
      },
    ],
  },
  hermes: {
    id: "hermes",
    shortName: "Hermes",
    fullName: "Hermes Agent",
    icon: "Compass",
    supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], // 原生 6 档，严格不含 max
    effortHint: "原生 6 档（none / minimal / low / medium / high / xhigh · 无 max），按 Profile 隔离",
    supportsProtocol: false,
    supportsIsolatedLaunch: false,
    supportsProfiles: true,
    supportsMcpSelection: true,
    roleSectionTitle: "辅助任务模型（不支持独立轻量路由）",
    roles: [
      {
        key: "vision",
        label: "视觉理解",
        configPathHint: "auxiliary.vision",
        nativeSupported: true,
        supportsEffort: true,
      },
      {
        key: "compact",
        label: "上下文压缩 / 摘要",
        configPathHint: "auxiliary.compression",
        nativeSupported: true,
        supportsEffort: true,
      },
      {
        key: "summary",
        label: "会话标题生成",
        configPathHint: "auxiliary.title_generation",
        nativeSupported: true,
        supportsEffort: true,
      },
      {
        key: "subagent",
        label: "子代理执行",
        configPathHint: "delegation",
        nativeSupported: true,
        supportsEffort: true,
      },
    ],
  },
  paseo: {
    id: "paseo",
    shortName: "Paseo",
    fullName: "Paseo Host",
    icon: "Layers",
    supportedEfforts: [],
    effortHint: "仅接管上游服务连接。主模型与推理强度由 Paseo 宿主设置，MCP 由宿主管理。",
    supportsProtocol: false,
    supportsIsolatedLaunch: false,
    supportsProfiles: false,
    supportsMcpSelection: false,
    roleSectionTitle: "角色模型",
    roles: [],
  },
};

export function getTakeoverToolSpec(targetId: string): TakeoverToolSpec { // 获取目标工具元数据，未知目标安全降级为保守只读配置
  if (targetId in TAKEOVER_TOOL_SPECS) {
    return TAKEOVER_TOOL_SPECS[targetId as TakeoverTargetId];
  }
  return {
    id: targetId as TakeoverTargetId,
    shortName: targetId,
    fullName: targetId,
    icon: "Terminal",
    supportedEfforts: [],
    effortHint: "仅保留原配置，不主动猜测支持档位",
    supportsProtocol: false,
    supportsIsolatedLaunch: false,
    supportsProfiles: false,
    supportsMcpSelection: false,
    roleSectionTitle: "按用途分配模型",
    roles: [],
  };
}

export function sortTakeoverTargets<T extends { readonly targetId: string }>(targets: readonly T[]): T[] { // 按高保真双栏固定顺序排列受管目标（未知目标排在末尾）
  const orderMap = new Map<string, number>(TAKEOVER_TOOL_ORDER.map((id, idx) => [id, idx]));
  return [...targets].sort((a, b) => {
    const ia = orderMap.get(a.targetId) ?? 999;
    const ib = orderMap.get(b.targetId) ?? 999;
    return ia !== ib ? ia - ib : a.targetId.localeCompare(b.targetId);
  });
}

// ==================== 1. 真实模型目录构建（同账号同 ID 去重、不挂协议标签） ====================

export interface AgyModelTargetInfo { // 原生 AGY 实际请求目标校验信息（不影响其他客户端）
  readonly requestModel: string;
  readonly routable: boolean;
  readonly protocolSupported: boolean;
  readonly reasoningEfforts?: readonly StandardEffortLevel[];
  readonly unsupportedReason?: string;
}

export interface TakeoverModelOption { // 模型选择器单条展示项（严格不含协议标签）
  readonly key: string; // 唯一渲染键（route:<groupId> 或 account:<accountId>:<modelId>）
  readonly id: string; // 写入配置所使用的真实模型 ID / 路由别名
  readonly displayName?: string; // 可选展示名
  readonly groupKey: string; // 分组键
  readonly groupLabel: string; // 分组标题（路由组 / 账号名）
  readonly sourceType: "route" | "account";
  readonly sourceId: string; // groupId 或 accountId
  readonly sourceLabel: string; // 来源说明
  readonly contextTokens?: number; // 仅当上游或目录声明时展示
  readonly outputTokens?: number; // 仅当上游或目录声明时展示
  readonly caps: readonly ("推理" | "图像" | "工具")[]; // 仅基于真实声明能力生成
  readonly reasoningEfforts?: readonly StandardEffortLevel[]; // undefined = 未知（禁止推断）；[] = 明确无档位；非空 = 支持档位
  readonly agyTarget?: AgyModelTargetInfo; // 仅 targetId === "agy" 消费的真实路由与 thinkingBudget 透传能力
}

export type ModelPickerChipKey = "all" | "route" | "reasoning" | "vision" | "unknown";

// 接管只保存模型 ID。所有可能命中的通道都须声明该档位，缺声明与明确空集分开处理。
function commonEfforts(members: readonly (ProviderModelMetadata | undefined)[]): readonly StandardEffortLevel[] | undefined {
  const lists = members.map((m) => m?.capabilities?.reasoning === false ? [] : m?.capabilities?.reasoningEfforts);
  if (!lists.length || lists.some((levels) => levels === undefined)) return undefined;
  return EFFORT_ORDER.filter((level) => lists.every((levels) => levels?.some((value) => value === level)));
}

function buildCapsFromMetadata(meta?: ProviderModelMetadata): ("推理" | "图像" | "工具")[] { // 仅依据显式声明的能力标记生成胶囊
  const caps: ("推理" | "图像" | "工具")[] = [];
  if (!meta?.capabilities) return caps;
  if (meta.capabilities.reasoning === true) caps.push("推理");
  if (meta.capabilities.imageInput === true || meta.capabilities.inputModalities?.includes("image")) {
    caps.push("图像");
  }
  if (meta.capabilities.toolCalling === true) caps.push("工具");
  return caps;
}

export function formatCompactTokenCount(tokens?: number): string { // 格式化上下文/输出上限，未知时返回「未知」
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return "未知";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = Math.round(tokens / 1_000);
    return `${k}K`;
  }
  return String(tokens);
}

/**
 * 基于真实 pcc.providers.list 返回的 accounts 与 groups 构建模型目录：
 * 1) 仅纳入已启用账号与已启用路由组；
 * 2) 复用 providers-grouping.ts 的 groupAccountsByVendor + buildAccountModelDisplayRows 真实聚合分组与跨协议行合并逻辑：
 *    同一聚合账号下跨协议通道的相同模型 ID 严格只显示一次，且仅列出 member.models 中真实声明的模型（绝不列出仅有元数据未声明的孤立模型）；
 * 3) 不附带任何协议标签；
 * 4) 保留未知档位（undefined）与明确无档位（[]）的语义区分，绝不凭空推断。
 */
export function buildTakeoverModelCatalog(
  accounts: readonly UpstreamAccountView[],
  groups: readonly RoutingGroupView[],
): TakeoverModelOption[] {
  const catalog: TakeoverModelOption[] = [];
  const enabledAccounts = accounts.filter((acc) => !acc.disabled && (acc.takeoverEligible ?? !acc.needsCredentials));

  // 展示值可包含本机目录补全，但可选档位仅使用预览认可的原始声明和官方补全。
  const byAccount = new Map<string, Map<string, { display?: ProviderModelMetadata; verified?: ProviderModelMetadata }>>();
  const byModel = new Map<string, (ProviderModelMetadata | undefined)[]>();
  for (const acc of enabledAccounts) {
    const declared = new Map<string, { display?: ProviderModelMetadata; verified?: ProviderModelMetadata }>();
    const display = new Map(getAccountDisplayMetadata(acc).map((meta) => [meta.id, meta]));
    const verified = new Map<string, ProviderModelMetadata>();
    for (const meta of acc.takeoverModelMetadata ?? acc.modelMetadata ?? []) {
      if (!verified.has(meta.id)) verified.set(meta.id, meta);
    }
    for (const id of new Set(acc.models)) {
      const meta = verified.get(id);
      declared.set(id, { display: display.get(id), verified: meta });
      const channels = byModel.get(id) ?? [];
      channels.push(meta);
      byModel.set(id, channels);
    }
    byAccount.set(acc.accountId, declared);
  }

  const resolveAgyTarget = (modelId: string): AgyModelTargetInfo => {
    const requestModel = resolveAgyRequestModel(modelId);
    const { routes } = resolveCatalogRoutesForModel(requestModel, groups, enabledAccounts);
    if (!routes.some((route) => route.account)) {
      return {
        requestModel,
        routable: false,
        protocolSupported: false,
        unsupportedReason: formatAgyUnroutableModelMessage(modelId, requestModel),
      };
    }
    const hasNonGemini = routes.some(({ account }) => account && !isAgyEffortProtocolSupported(account.protocol));
    if (hasNonGemini) {
      return {
        requestModel,
        routable: true,
        protocolSupported: false,
        unsupportedReason: AGY_UNSUPPORTED_PROTOCOL_EFFORT_MESSAGE,
      };
    }
    if (routes.some(({ account }) => !account)) {
      return {
        requestModel,
        routable: true,
        protocolSupported: true,
        reasoningEfforts: undefined,
      };
    }
    return {
      requestModel,
      routable: true,
      protocolSupported: true,
      reasoningEfforts: commonEfforts(
        routes.map(({ account, modelId: upstreamId }) => byAccount.get(account!.accountId)?.get(upstreamId)?.verified),
      ),
    };
  };

  // 1. 已启用路由组
  const seenGroupAliases = new Set<string>();
  for (const group of groups) {
    if (group.disabled) continue;
    const alias = group.modelAlias.trim();
    if (!alias || seenGroupAliases.has(alias)) continue;
    seenGroupAliases.add(alias);

    // 别名优先于同名直连模型。无有效成员时服务端连模型本身也会拒绝。
    const members = group.members.map((m) => byAccount.get(m.accountId)?.get(m.upstreamModel));
    if (!members.some(Boolean)) continue;
    const routeEfforts = commonEfforts(members.map((m) => m?.verified));
    const memberMetas = members.map((m) => m?.display);
    const firstMeta = memberMetas.find(Boolean);
    const caps = new Set<"推理" | "图像" | "工具">();
    for (const meta of memberMetas) {
      for (const cap of buildCapsFromMetadata(meta)) caps.add(cap);
    }

    catalog.push({
      key: `route:${group.groupId}`,
      id: alias,
      displayName: group.name,
      groupKey: "route",
      groupLabel: "路由组",
      sourceType: "route",
      sourceId: group.groupId,
      sourceLabel: `${group.name}（${group.members.length} 通道）`,
      contextTokens: firstMeta?.contextWindow ?? firstMeta?.maxInputTokens,
      outputTokens: firstMeta?.maxOutputTokens,
      caps: Array.from(caps),
      reasoningEfforts: routeEfforts,
      agyTarget: resolveAgyTarget(alias),
    });
  }

  // 2. 已启用上游账号：复用 providers-grouping 真实厂商归组与跨协议聚合行合并（同聚合账号跨协议同模型 ID 严格只显示一次）
  const vendorGroups = groupAccountsByVendor(enabledAccounts);
  for (const vendorGroup of vendorGroups) {
    const labelCounts = new Map<string, number>();
    for (const card of vendorGroup.aggregatedAccounts) {
      const baseLabel = card.label.trim() || vendorGroup.displayName;
      labelCounts.set(baseLabel, (labelCounts.get(baseLabel) ?? 0) + 1);
    }

    for (const card of vendorGroup.aggregatedAccounts) {
      const displayRows = buildAccountModelDisplayRows(card);
      if (displayRows.length === 0) continue;

      const baseLabel = card.label.trim() || vendorGroup.displayName;
      const maskedHint = card.maskedSecret ? ` (${card.maskedSecret})` : "";
      const groupTitle = (labelCounts.get(baseLabel) ?? 0) > 1 && maskedHint ? `${baseLabel}${maskedHint}` : baseLabel;

      for (const row of displayRows) {
        if (seenGroupAliases.has(row.modelId)) continue;
        catalog.push({
          key: `account:${card.cardKey}:${row.modelId}`,
          id: row.modelId,
          displayName: row.metadata?.displayName,
          groupKey: `account:${card.cardKey}`,
          groupLabel: groupTitle,
          sourceType: "account",
          sourceId: card.primary.accountId,
          sourceLabel: `${baseLabel}${maskedHint}`, // 不附带任何协议标签
          contextTokens: row.contextValue,
          outputTokens: row.maxOutputTokens,
          caps: buildCapsFromMetadata(row.metadata),
          reasoningEfforts: commonEfforts(byModel.get(row.modelId) ?? []),
          agyTarget: resolveAgyTarget(row.modelId),
        });
      }
    }
  }

  return catalog;
}

/**
 * 按模型 ID 从目录中查找元数据（同名行在建目录时已统一可选档位，优先命中首个条目展示上下文）。
 */
export function findModelOptionById(
  catalog: readonly TakeoverModelOption[],
  modelId: string | undefined,
): TakeoverModelOption | null {
  const normalized = modelId?.trim();
  if (!normalized) return null;
  return catalog.find((item) => item.id === normalized) ?? null;
}

export function filterModelCatalog( // 模型选择器实时搜索与能力胶囊过滤
  catalog: readonly TakeoverModelOption[],
  query: string,
  chip: ModelPickerChipKey,
): TakeoverModelOption[] {
  const q = query.trim().toLowerCase();
  return catalog.filter((item) => {
    if (chip === "route" && item.sourceType !== "route") return false;
    if (chip === "reasoning" && !item.caps.includes("推理")) return false;
    if (chip === "vision" && !item.caps.includes("图像")) return false;
    if (chip === "unknown" && item.reasoningEfforts !== undefined) return false;
    if (!q) return true;
    const hay = [
      item.id,
      item.displayName ?? "",
      item.groupLabel,
      item.sourceLabel,
      item.caps.join(" "),
      item.reasoningEfforts === undefined ? "未知档位 unknown" : item.reasoningEfforts.join(" "),
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}

// ==================== 2. 工具 × 模型 推理强度交集（显式区分无档位 vs 未知） ====================

export type EffortIntersectionKind =
  | "unknown"
  | "none_supported"
  | "no_intersection"
  | "unroutable"
  | "unsupported_protocol"
  | "available";

export interface EffortIntersectionResult { // 档位交集判定结果
  readonly kind: EffortIntersectionKind;
  readonly levels: readonly StandardEffortLevel[];
  readonly reason?: string;
}

export function normalizeEffortValue(raw: string | undefined | null): string | undefined { // 规范化努力值：标准小写，空串 "" 表示显式清除
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim().toLowerCase();
  return trimmed;
}

export function computeEffortIntersection( // 严格区分：未知(undefined)、明确无档位([])、不可路由、跨协议不支持、无交集、可用交集
  targetId: string,
  modelOption: Pick<TakeoverModelOption, "reasoningEfforts" | "agyTarget"> | null | undefined,
): EffortIntersectionResult {
  if (targetId === "agy" && modelOption?.agyTarget) {
    const agyTarget = modelOption.agyTarget;
    if (!agyTarget.routable) {
      return { kind: "unroutable", levels: [], reason: agyTarget.unsupportedReason };
    }
    if (!agyTarget.protocolSupported) {
      return { kind: "unsupported_protocol", levels: [], reason: agyTarget.unsupportedReason };
    }
    return computeEffortIntersection("agy", { reasoningEfforts: agyTarget.reasoningEfforts });
  }
  if (!modelOption || modelOption.reasoningEfforts === undefined) {
    return { kind: "unknown", levels: [] };
  }
  if (modelOption.reasoningEfforts.length === 0) {
    return { kind: "none_supported", levels: [] };
  }
  const spec = getTakeoverToolSpec(targetId);
  const clientSet = new Set<string>(spec.supportedEfforts);
  const modelSet = new Set<string>(modelOption.reasoningEfforts.map((lv) => lv.toLowerCase()));
  const levels = EFFORT_ORDER.filter((lv) => clientSet.has(lv) && modelSet.has(lv));
  if (levels.length === 0) {
    return { kind: "no_intersection", levels: [] };
  }
  return { kind: "available", levels };
}

export function formatEffortSummaryText(result: EffortIntersectionResult): string { // 供模型列表与选择器展示的精简档位说明
  switch (result.kind) {
    case "unknown":
      return "档位未知（不推断）";
    case "none_supported":
      return "无推理强度档位";
    case "no_intersection":
      return "工具与模型无交集档位";
    case "unroutable":
      return result.reason ?? "实际请求型号不可路由";
    case "unsupported_protocol":
      return "非 Gemini 协议 · 禁设档位（thinkingBudget 无法可靠透传）";
    case "available":
      return `可用档位：${result.levels.join(" / ")}`;
  }
}

// ==================== 3. 草稿隔离、Profile 作用域与增量变更构造 ====================

export interface TakeoverRoleDraft { // 单角色本地草稿状态
  readonly model: string;
  readonly effort?: string; // undefined=未设置/不改，""=显式清除，小写字符串=指定档位
}

export interface TakeoverDraft { // 单个工具（或 Hermes 单 Profile）的独立草稿
  readonly primaryModel?: string;
  readonly primaryEffort?: string;
  readonly protocol?: string;
  readonly isolatedLaunch?: boolean;
  readonly roles: Readonly<Record<string, TakeoverRoleDraft>>;
  readonly selectedMcpIds?: readonly string[];
}

export function getDraftScopeKey(targetId: string, hermesProfile?: string): string { // 严格隔离不同工具与 Hermes 不同 Profile 的草稿键
  if (targetId === "hermes") {
    return `hermes:${(hermesProfile || "default").trim() || "default"}`;
  }
  return targetId;
}

export function listHermesProfileNames(target: ExtendedTargetInspection): string[] { // 从真实探测结果读取 Hermes Profile 列表（default 排首位）
  const keys = Object.keys(target.profiles ?? {}).filter((k) => k.trim().length > 0);
  if (keys.length === 0) {
    const fallback = target.settings?.profile?.trim();
    return [fallback || "default"];
  }
  return keys.sort((a, b) => {
    if (a === "default") return -1;
    if (b === "default") return 1;
    return a.localeCompare(b);
  });
}

function cloneTakeoverSettingsToDraft(source?: TakeoverSettings): TakeoverDraft { // 将服务端真实探测到的 settings 归一化为不可变本地基线
  const roles: Record<string, TakeoverRoleDraft> = {};
  if (source?.roles) {
    for (const [key, val] of Object.entries(source.roles)) {
      if (!val || typeof val.model !== "string") continue;
      roles[key] = {
        model: val.model.trim(),
        effort: normalizeEffortValue(val.effort),
      };
    }
  }
  return {
    primaryModel: source?.primaryModel?.trim() || undefined,
    primaryEffort: normalizeEffortValue(source?.primaryEffort),
    protocol: source?.protocol?.trim() || undefined,
    isolatedLaunch: typeof source?.isolatedLaunch === "boolean" ? source.isolatedLaunch : undefined,
    roles,
    selectedMcpIds: Array.isArray(source?.selectedMcpIds)
      ? Array.from(new Set(source.selectedMcpIds.map((id) => id.trim()).filter(Boolean)))
      : undefined,
  };
}

export function extractCommittedDraft(
  target: ExtendedTargetInspection,
  activeHermesProfile?: string,
): TakeoverDraft { // 读取目标（或 Hermes 指定 Profile）的已生效配置基线
  if (target.targetId === "hermes") {
    const profileKey = (activeHermesProfile || listHermesProfileNames(target)[0] || "default").trim();
    const profileSettings = target.profiles?.[profileKey] ?? (target.settings?.profile === profileKey ? target.settings : undefined);
    return cloneTakeoverSettingsToDraft(profileSettings);
  }
  return cloneTakeoverSettingsToDraft(target.settings);
}

export interface TakeoverFieldChange { // 单条待应用差异摘要（供顶部变更条与弹窗预览展示）
  readonly label: string;
  readonly path: string;
  readonly dimension: TakeoverDimension;
  readonly before: string;
  readonly after: string;
}

function formatProtocolLabel(protocol?: string): string {
  const matched = TAKEOVER_PROTOCOL_OPTIONS.find((opt) => opt.id === protocol);
  return matched ? matched.label : protocol || "未设置";
}

function sameIdSet(a?: readonly string[], b?: readonly string[]): boolean {
  const sa = [...new Set(a ?? [])].sort();
  const sb = [...new Set(b ?? [])].sort();
  return sa.length === sb.length && sa.every((val, idx) => val === sb[idx]);
}

function formatEffortDisplay(val?: string): string {
  if (val === undefined) return "未设置";
  if (val === "") return "已清除";
  return val;
}

/**
 * 计算本地草稿相对真实已生效基线的逐字段差异（严格按工具合法字段与维度归属过滤）。
 */
export function computeTakeoverDraftChanges(
  targetId: string,
  committed: TakeoverDraft,
  draft: TakeoverDraft,
): TakeoverFieldChange[] {
  const spec = getTakeoverToolSpec(targetId);
  const changes: TakeoverFieldChange[] = [];
  if (spec.id === "paseo") return changes;

  if ((draft.primaryModel ?? "") !== (committed.primaryModel ?? "")) {
    changes.push({
      label: "主模型",
      path: "primaryModel",
      dimension: "providers",
      before: committed.primaryModel || "未设置",
      after: draft.primaryModel || "未设置",
    });
  }

  if (draft.primaryEffort !== committed.primaryEffort) {
    changes.push({
      label: "主推理强度",
      path: "primaryEffort",
      dimension: "providers",
      before: formatEffortDisplay(committed.primaryEffort),
      after: formatEffortDisplay(draft.primaryEffort),
    });
  }

  if (spec.supportsProtocol && (draft.protocol ?? "") !== (committed.protocol ?? "")) {
    changes.push({
      label: "接入协议",
      path: "protocol",
      dimension: "providers",
      before: formatProtocolLabel(committed.protocol),
      after: formatProtocolLabel(draft.protocol),
    });
  }

  if (spec.supportsIsolatedLaunch && draft.isolatedLaunch !== committed.isolatedLaunch) {
    changes.push({
      label: "独立启动配置",
      path: "isolatedLaunch",
      dimension: "providers",
      before: committed.isolatedLaunch ? "开启" : "关闭",
      after: draft.isolatedLaunch ? "开启" : "关闭",
    });
  }

  for (const roleSpec of spec.roles) {
    if (!roleSpec.nativeSupported) continue; // 无原生支持的角色绝不计入待保存改动
    const baseRole = committed.roles[roleSpec.key];
    const curRole = draft.roles[roleSpec.key];
    const baseModel = baseRole?.model ?? "";
    const curModel = curRole?.model ?? "";
    if (curModel !== baseModel) {
      changes.push({
        label: roleSpec.label,
        path: `roles.${roleSpec.key}.model`,
        dimension: "providers",
        before: baseModel || "未设置",
        after: curModel || "未设置",
      });
    }
    if (roleSpec.supportsEffort && curRole?.effort !== baseRole?.effort) {
      changes.push({
        label: `${roleSpec.label} 强度`,
        path: `roles.${roleSpec.key}.effort`,
        dimension: "providers",
        before: formatEffortDisplay(baseRole?.effort),
        after: formatEffortDisplay(curRole?.effort),
      });
    }
  }

  if (spec.supportsMcpSelection && draft.selectedMcpIds !== undefined && !sameIdSet(committed.selectedMcpIds, draft.selectedMcpIds)) {
    changes.push({
      label: "托管 MCP 服务",
      path: "selectedMcpIds",
      dimension: "mcp",
      before: `${committed.selectedMcpIds?.length ?? 0} 项`,
      after: `${draft.selectedMcpIds.length} 项`,
    });
  }

  return changes;
}

const VALID_PROTOCOLS = new Set<string>(TAKEOVER_PROTOCOL_OPTIONS.map((p) => p.id));

/**
 * 构造仅包含「显式变更字段 + 必要作用域」的 TakeoverSettings 补丁：
 * - 按 dimensions 严格裁剪（仅提交所选维度下的改动）；
 * - 未知/未改动/只读信息绝不写入；
 * - 努力值统一标准小写，空串 "" 表达显式清除；
 * - Hermes 始终携带 profile 作用域以定位目标配置目录。
 */
export interface HermesMcpEligibilityResult { // Hermes MCP 显式授权筛选结果（严格对齐 server/modules/mcp/types.ts hermesMcpServers）
  readonly eligible: readonly McpServerView[]; // 仅含 enabled && !needsCredentials && endpoints.hermes.serverPolicies[id].enabled 的服务
  readonly eligibleIdSet: ReadonlySet<string>; // 可选服务 ID 白名单集合
  readonly unauthorizedCount: number; // 全局存在但未满足 Hermes 授权条件的服务数
}

/**
 * 严格按 server/modules/mcp/types.ts `hermesMcpServers` 规则筛选 Hermes 可选 MCP 服务：
 * 仅允许 enabled === true && !needsCredentials && serverId !== "." && serverId !== ".."
 * 且 endpoints 中 agentId === "hermes" 对该服务显式 serverPolicies[].enabled === true。
 */
export function resolveHermesEligibleMcpServers(
  servers: readonly McpServerView[],
  endpoints: readonly McpEndpointView[],
): HermesMcpEligibilityResult {
  const hermesEndpoint = endpoints.find((ep) => ep.agentId === "hermes");
  const authorizedPolicyIds = new Set<string>(
    (hermesEndpoint?.serverPolicies ?? []).filter((p) => p.enabled === true).map((p) => p.serverId),
  );

  const eligible: McpServerView[] = [];
  for (const srv of servers) {
    if (
      srv.enabled === true &&
      !srv.needsCredentials &&
      srv.serverId !== "." &&
      srv.serverId !== ".." &&
      authorizedPolicyIds.has(srv.serverId)
    ) {
      eligible.push(srv);
    }
  }

  return {
    eligible,
    eligibleIdSet: new Set(eligible.map((s) => s.serverId)),
    unauthorizedCount: Math.max(0, servers.length - eligible.length),
  };
}

export function filterAuthorizedMcpIds( // 将选中 MCP ID 列表过滤到已授权白名单内（防止把未授权服务写入草稿或提交）
  ids: readonly string[] | undefined,
  eligibleIdSet?: ReadonlySet<string>,
): string[] {
  const cleaned = Array.from(new Set((ids ?? []).map((id) => id.trim()).filter(Boolean)));
  if (!eligibleIdSet) return cleaned;
  return cleaned.filter((id) => eligibleIdSet.has(id));
}

export function buildTakeoverSettingsPatch(
  targetId: string,
  committed: TakeoverDraft,
  draft: TakeoverDraft,
  dimensions: readonly TakeoverDimension[],
  activeHermesProfile?: string,
  eligibleHermesMcpIds?: ReadonlySet<string>,
): TakeoverSettings | undefined {
  const spec = getTakeoverToolSpec(targetId);
  const includeProviders = spec.id !== "paseo" && dimensions.includes("providers");
  const includeMcp = dimensions.includes("mcp");

  const patch: TakeoverSettings = {};
  let hasFieldDelta = false;

  if (includeProviders) {
    if (draft.primaryModel && draft.primaryModel !== committed.primaryModel) {
      patch.primaryModel = draft.primaryModel;
      hasFieldDelta = true;
    }

    if (draft.primaryEffort !== undefined && draft.primaryEffort !== committed.primaryEffort) {
      const normalized = normalizeEffortValue(draft.primaryEffort);
      if (normalized !== undefined) {
        patch.primaryEffort = normalized; // 小写或 ""（显式清除）
        hasFieldDelta = true;
      }
    }

    if (
      spec.supportsProtocol &&
      draft.protocol &&
      VALID_PROTOCOLS.has(draft.protocol) &&
      draft.protocol !== committed.protocol
    ) {
      patch.protocol = draft.protocol;
      hasFieldDelta = true;
    }

    if (
      spec.supportsIsolatedLaunch &&
      typeof draft.isolatedLaunch === "boolean" &&
      draft.isolatedLaunch !== committed.isolatedLaunch
    ) {
      patch.isolatedLaunch = draft.isolatedLaunch;
      hasFieldDelta = true;
    }

    const changedRoles: Record<string, TakeoverRoleSetting> = {};
    for (const roleSpec of spec.roles) {
      if (!roleSpec.nativeSupported) continue; // 无原生支持的角色绝不构造写入载荷
      const baseRole = committed.roles[roleSpec.key];
      const curRole = draft.roles[roleSpec.key];
      if (!curRole?.model) continue; // 未知或未选模型的槽位不写
      const modelChanged = curRole.model !== (baseRole?.model ?? "");
      const effortChanged = roleSpec.supportsEffort && curRole.effort !== undefined && curRole.effort !== baseRole?.effort;
      if (!modelChanged && !effortChanged) continue;

      const entry: TakeoverRoleSetting = { model: curRole.model };
      if (effortChanged) {
        const normalizedEffort = normalizeEffortValue(curRole.effort);
        if (normalizedEffort !== undefined) {
          entry.effort = normalizedEffort;
        }
      }
      changedRoles[roleSpec.key] = entry;
    }

    if (Object.keys(changedRoles).length > 0) {
      patch.roles = changedRoles;
      hasFieldDelta = true;
    }
  }

  if (includeMcp && spec.supportsMcpSelection && draft.selectedMcpIds !== undefined) {
    const cleanedIds = filterAuthorizedMcpIds(draft.selectedMcpIds, eligibleHermesMcpIds);
    // 未动过服务时不能因撤权自动改配置。用户主动清空时须与完整基线比较，保留 []。
    if (!sameIdSet(committed.selectedMcpIds, draft.selectedMcpIds) && !sameIdSet(committed.selectedMcpIds, cleanedIds)) {
      patch.selectedMcpIds = cleanedIds;
      hasFieldDelta = true;
    }
  }

  // Hermes 始终携带必要 profile 作用域（便于后端定位 default 或具体 profile 目录）
  if (spec.supportsProfiles) {
    const scopeProfile = (activeHermesProfile || "default").trim() || "default";
    patch.profile = scopeProfile;
    return patch;
  }

  return hasFieldDelta ? patch : undefined;
}

/**
 * 依据当前草稿改动与目标适用维度推导默认预览维度（如仅改了 MCP 则仅预览 mcp，避免误动 providers）。
 */
export function resolveDefaultPreviewDimensions(
  target: Pick<ExtendedTargetInspection, "applicableDimensions" | "status">,
  changes: readonly TakeoverFieldChange[],
  overrideDimensions?: readonly TakeoverDimension[],
): TakeoverDimension[] {
  const allowed = new Set<TakeoverDimension>(target.applicableDimensions);
  if (overrideDimensions && overrideDimensions.length > 0) {
    const filtered = overrideDimensions.filter((dim) => allowed.has(dim));
    if (filtered.length > 0) return filtered;
  }
  if (changes.length > 0 && target.status === "TakenOver") {
    const touched = Array.from(new Set(changes.map((c) => c.dimension))).filter((dim) => allowed.has(dim));
    if (touched.length > 0) return touched;
  }
  return [...target.applicableDimensions];
}

export function buildAgyLauncherCommand(isolatedLaunch: boolean | undefined): string { // AGY 统一启动命令（严格对齐共同契约）
  return isolatedLaunch === false ? "agy" : AGY_LAUNCHER_COMMAND;
}

/**
 * 结合真实探测状态与逐维度状态生成精准接管状态徽标（区分「仅 MCP」与全维度已接管）。
 */
export function resolveRealTakeoverStatusBadge(
  target: Pick<ExtendedTargetInspection, "status" | "dimensionStatuses" | "applicableDimensions">,
): { readonly label: string; readonly tone: SemanticTone; readonly isMcpOnly: boolean } {
  const mcpTaken = target.dimensionStatuses.mcp === "taken_over";
  const provStatus = target.dimensionStatuses.providers;
  const provNotTaken = provStatus !== "taken_over";

  if (mcpTaken && provNotTaken && target.status !== "ParseError" && target.status !== "Drifted") {
    return { label: "仅 MCP", tone: "accent", isMcpOnly: true };
  }
  const meta = getTargetStatusMeta(target.status);
  return { label: meta.label, tone: meta.tone, isMcpOnly: false };
}

/**
 * 在切换模型后安全协调推理档位：
 * - 若新模型档位为未知(unknown)：绝不推断，恢复为原基线值（防止写入猜测档位）；
 * - 若新模型明确无档位(none_supported)：若原基线曾配置过档位则标为 ""（显式清除），否则保持 undefined；
 * - 若新模型有可用交集(available)：保留仍合法的当前档位，旧档位确认不兼容时显式清除。
 */
export function reconcileEffortOnModelPick(
  targetId: string,
  modelOption: TakeoverModelOption | null,
  currentEffort: string | undefined,
  committedEffort: string | undefined,
  committedModel?: string,
): string | undefined {
  const intersection = computeEffortIntersection(targetId, modelOption);
  if (intersection.kind === "unsupported_protocol" || intersection.kind === "unroutable") {
    if (modelOption?.id === committedModel || !committedEffort) return committedEffort;
    return ""; // 切换到不可透传档位的目标时显式清空旧档位，避免带旧档落盘被拒
  }
  if (intersection.kind === "unknown") {
    return committedEffort; // 未知档位绝不推断，保持与基线一致以免产生伪写入
  }
  if (currentEffort && intersection.levels.includes(currentEffort as StandardEffortLevel)) {
    return currentEffort;
  }
  // 点回原模型时恢复基线，不能因目录变化误删未改动的配置。
  if (modelOption?.id === committedModel || !committedEffort ||
      intersection.levels.includes(committedEffort as StandardEffortLevel)) return committedEffort;
  return ""; // undefined 表示不修改，只有空串才会让适配器清除旧档位
}
