import type {
  ModelRewriteRuleSchema,
  OutboundPolicySchema,
  OutboundRedactionModeSchema,
  ReasoningEffortLevelSchema,
  RoutingGroupMemberSchema,
  RoutingGroupViewSchema,
  RoutingStrategySchema,
  UpstreamAccountViewSchema,
} from "../../../shared/rpc"; // 引入共享账号、路由组及高级策略只读视图类型
import type { AccountHealthState } from "../../shell/tokens"; // 引入全站统一账号四态枚举

// 改动原因：P2-B 扩展 ProvidersTab 与 RouteGroupModal 纯辅助函数集，支持路由策略/最大尝试次数/模型改写规则/出站脱敏与覆写/成员权重限流能力的草稿往返回显、校验与显式清除语义，严格对齐 providers/rpc.ts；影响范围：client/tabs/providers/

type AccountView = typeof UpstreamAccountViewSchema["_output"];
type RoutingGroupView = typeof RoutingGroupViewSchema["_output"];
export type RoutingStrategy = typeof RoutingStrategySchema["_output"];
export type OutboundRedactionMode = typeof OutboundRedactionModeSchema["_output"];
export type ReasoningEffortLevel = typeof ReasoningEffortLevelSchema["_output"];
export type ModelRewriteRule = typeof ModelRewriteRuleSchema["_output"];
export type OutboundPolicyPayload = typeof OutboundPolicySchema["_output"];
export type RoutingGroupMemberPayload = typeof RoutingGroupMemberSchema["_output"];

export const DEFAULT_ROUTE_GROUP_MAX_ATTEMPTS = 2; // 与服务端 gateway.ts (maxAttempts ?? 2) 一致的默认尝试次数
export const MAX_ROUTE_GROUP_REWRITE_RULES = 32; // 模型改写规则最大条数（对齐 ModelRewriteRuleSchema）
export const MAX_ROUTE_GROUP_CUSTOM_PATTERNS = 32; // 自定义脱敏正则最大条数（对齐 OutboundPolicySchema）
export const MAX_ROUTE_GROUP_PATTERN_LENGTH = 256; // 单条正则/改写字段最大长度
export const MAX_ROUTE_GROUP_PROMPT_AFFIX_LENGTH = 16_384; // 系统提示词前后缀最大长度

export interface ModelRewriteRuleDraft { // 模型名改写规则表单行草稿
  readonly pattern: string;
  readonly replacement: string;
}

export interface OutboundPolicyDraft { // 出站脱敏与参数覆写表单草稿
  readonly redactionMode: OutboundRedactionMode;
  readonly customPatternsText: string; // 按行输入的自定义正则，提交时过滤空行
  readonly systemPromptPrefix: string;
  readonly systemPromptSuffix: string;
  readonly defaultTemperatureText: string;
  readonly defaultReasoningEffort: ReasoningEffortLevel | "";
}

export interface RouteGroupAdvancedBaseline { // 编辑态既有高级字段存在标记，用于精准区分「保持省略」与「显式清除」
  readonly hadStrategy: boolean;
  readonly hadMaxAttempts: boolean;
  readonly hadModelRewriteRules: boolean;
  readonly hadOutboundPolicy: boolean;
}

export interface GroupMemberDraft { // 可视化路由组成员草稿项（高级字段均可选，保持既有简单结构零破坏兼容）
  readonly accountId: string; // 上游账号 ID
  readonly upstreamModel: string; // 上游实际模型 ID
  readonly weightText?: string; // 权重文本（1..100）
  readonly rpmLimitText?: string; // 每分钟请求数上限文本
  readonly tpmLimitText?: string; // 每分钟估算 Token 上限文本
  readonly maxConcurrencyText?: string; // 最大并发数上限文本
  readonly vision?: boolean; // 视觉能力声明（undefined 默认支持，false 声明不支持，true 显式支持）
  readonly maxContextTokensText?: string; // 最大上下文 Token 上限文本
}

export interface RouteGroupDraft { // 路由组弹窗编辑草稿
  readonly groupId: string | null; // null 表示新建，非空表示原地编辑既有组
  readonly name: string; // 路由组名称
  readonly modelAlias: string; // 对外暴露模型别名
  readonly disabled: boolean; // 是否停用该路由组
  readonly members: readonly GroupMemberDraft[]; // 按顺序排列的 Failover 成员链
  readonly strategy?: RoutingStrategy; // 路由策略（默认 priority）
  readonly maxAttemptsText?: string; // 最大尝试次数文本（留空默认 2，范围 1..10）
  readonly modelRewriteRules?: readonly ModelRewriteRuleDraft[]; // 模型名改写规则列表
  readonly outboundPolicy?: OutboundPolicyDraft; // 出站脱敏与参数覆写草稿
  readonly _baseline?: RouteGroupAdvancedBaseline; // 编辑既有路由组时的高级字段基线
}

export interface RouteGroupUpsertPayload { // 严格对齐 providersUpsertGroupRpc 入参的提交载荷
  readonly groupId?: string;
  readonly name: string;
  readonly modelAlias: string;
  readonly disabled: boolean;
  readonly strategy?: RoutingStrategy;
  readonly maxAttempts?: number;
  readonly modelRewriteRules?: ModelRewriteRule[];
  readonly outboundPolicy?: OutboundPolicyPayload;
  readonly members: RoutingGroupMemberPayload[];
}

export type BuildGroupPayloadResult =
  | { readonly ok: true; readonly payload: RouteGroupUpsertPayload }
  | { readonly ok: false; readonly message: string };

export interface ResolvedMemberAccountInfo { // 路由组成员对应的可读账号健康摘要
  readonly accountId: string;
  readonly label: string;
  readonly missing: boolean;
  readonly state: AccountHealthState | null;
  readonly cooldownRemainingSec?: number;
  readonly needsCredentials: boolean;
  readonly protocolLabel: string;
}

export function extractDomainLabel(baseUrl: string): string { // 从 Base URL 提取简洁主机域名（解析失败安全回退原文）
  try {
    const parsed = new URL(baseUrl); // 使用标准 URL 解析主机与端口
    return parsed.host || baseUrl; // 返回含端口的主机名
  } catch {
    return baseUrl; // 非标准地址回退原始文本
  }
}

export function findAffectedRoutingGroups( // 计算删除指定账号时受影响的路由组展示名列表
  accountId: string,
  groups: readonly RoutingGroupView[],
): string[] {
  const affected: string[] = [];
  for (const group of groups) {
    if (group.members.some((member) => member.accountId === accountId)) {
      affected.push(`${group.name} (${group.modelAlias})`); // 展示可读组名与模型别名便于确认防误删
    }
  }
  return affected;
}

export function filterAccountsBySearch( // 按账号名称、协议、域名或声明模型过滤账号列表
  accounts: readonly AccountView[],
  rawQuery: string,
): AccountView[] {
  const query = rawQuery.trim().toLowerCase(); // 忽略首尾空格与大小写
  if (!query) return [...accounts]; // 空搜索返回全部账号
  return accounts.filter((acct) => {
    const domain = extractDomainLabel(acct.baseUrl).toLowerCase(); // 提取域名辅助匹配
    const fields = [
      acct.label,
      acct.accountId,
      acct.protocol,
      acct.oauthProvider ?? "",
      acct.baseUrl,
      domain,
      ...acct.models,
    ];
    return fields.some((item) => item.toLowerCase().includes(query)); // 任一字段命中即保留
  });
}

export function filterRoutingGroupsBySearch( // 按组名、别名、成员可读账号名或上游模型过滤路由组列表
  groups: readonly RoutingGroupView[],
  accountsById: ReadonlyMap<string, AccountView>,
  rawQuery: string,
): RoutingGroupView[] {
  const query = rawQuery.trim().toLowerCase(); // 忽略首尾空格与大小写
  if (!query) return [...groups]; // 空搜索返回全部路由组
  return groups.filter((group) => {
    if (
      group.name.toLowerCase().includes(query) ||
      group.modelAlias.toLowerCase().includes(query) ||
      group.groupId.toLowerCase().includes(query)
    ) {
      return true; // 组基础信息直接命中
    }
    return group.members.some((member) => {
      const acct = accountsById.get(member.accountId);
      return (
        member.upstreamModel.toLowerCase().includes(query) ||
        member.accountId.toLowerCase().includes(query) ||
        Boolean(acct && acct.label.toLowerCase().includes(query))
      );
    });
  });
}

export function resolveMemberAccountInfo( // 将裸 accountId 解析为可读账号名称与实时中文健康态元信息
  member: { accountId: string; upstreamModel: string },
  accountsById: ReadonlyMap<string, AccountView>,
  nowMs: number = Date.now(),
): ResolvedMemberAccountInfo {
  const acct = accountsById.get(member.accountId);
  if (!acct) {
    return {
      accountId: member.accountId,
      label: `缺失账号 (${member.accountId})`,
      missing: true,
      state: null,
      needsCredentials: false,
      protocolLabel: "未知",
    };
  }
  const cooldownRemainingSec =
    acct.state === "cooldown" && typeof acct.cooldownUntil === "number" && acct.cooldownUntil > nowMs
      ? Math.ceil((acct.cooldownUntil - nowMs) / 1_000)
      : undefined; // 计算剩余冷却秒数供中文徽标展示
  return {
    accountId: acct.accountId,
    label: acct.label,
    missing: false,
    state: acct.state,
    cooldownRemainingSec,
    needsCredentials: Boolean(acct.needsCredentials),
    protocolLabel: acct.authType === "oauth" ? `OAuth:${acct.oauthProvider}` : acct.protocol,
  };
}

export function findGroupAliasModelCollision( // 检测路由组别名是否与已启用账号声明模型重名（仅提示不阻断）
  group: RoutingGroupView,
  accounts: readonly AccountView[],
): string[] {
  const normalizedAlias = group.modelAlias.trim();
  const strippedAlias = normalizedAlias.startsWith("pcc/") ? normalizedAlias.slice(4) : normalizedAlias; // 兼容 pcc/ 前缀碰撞检查
  const collidedLabels: string[] = [];
  for (const acct of accounts) {
    if (acct.disabled) continue; // 停用账号不参与实际路由竞争
    if (acct.models.some((modelId) => modelId === normalizedAlias || modelId === strippedAlias)) {
      collidedLabels.push(acct.label); // 记录存在同名声明模型的可用账号名
    }
  }
  return collidedLabels;
}

export function createDefaultOutboundPolicyDraft(): OutboundPolicyDraft { // 默认出站保护草稿（默认关闭脱敏，所有覆写留空）
  return {
    redactionMode: "off",
    customPatternsText: "",
    systemPromptPrefix: "",
    systemPromptSuffix: "",
    defaultTemperatureText: "",
    defaultReasoningEffort: "",
  };
}

export function createEmptyRouteGroupDraft(accounts: readonly AccountView[]): RouteGroupDraft { // 生成默认带 1 位成员的新建路由组草稿
  return {
    groupId: null,
    name: "",
    modelAlias: "",
    disabled: false,
    members: addGroupMember([], accounts),
    strategy: "priority",
    maxAttemptsText: "",
    modelRewriteRules: [],
    outboundPolicy: createDefaultOutboundPolicyDraft(),
    _baseline: {
      hadStrategy: false,
      hadMaxAttempts: false,
      hadModelRewriteRules: false,
      hadOutboundPolicy: false,
    },
  };
}

export function createEditRouteGroupDraft(group: RoutingGroupView): RouteGroupDraft { // 从既有路由组完整回填原地编辑草稿（保真全部高级路由、限流与出站保护字段）
  const policy = group.outboundPolicy;
  return {
    groupId: group.groupId,
    name: group.name,
    modelAlias: group.modelAlias,
    disabled: Boolean(group.disabled),
    strategy: group.strategy ?? "priority",
    maxAttemptsText: group.maxAttempts !== undefined ? String(group.maxAttempts) : "",
    modelRewriteRules: (group.modelRewriteRules ?? []).map((rule) => ({
      pattern: rule.pattern,
      replacement: rule.replacement,
    })),
    outboundPolicy: {
      redactionMode: policy?.redactionMode ?? "off",
      customPatternsText: (policy?.customPatterns ?? []).join("\n"),
      systemPromptPrefix: policy?.systemPromptPrefix ?? "",
      systemPromptSuffix: policy?.systemPromptSuffix ?? "",
      defaultTemperatureText: policy?.defaultTemperature !== undefined ? String(policy.defaultTemperature) : "",
      defaultReasoningEffort: policy?.defaultReasoningEffort ?? "",
    },
    _baseline: {
      hadStrategy: group.strategy !== undefined,
      hadMaxAttempts: group.maxAttempts !== undefined,
      hadModelRewriteRules: (group.modelRewriteRules?.length ?? 0) > 0,
      hadOutboundPolicy: group.outboundPolicy !== undefined,
    },
    members: group.members.map((m) => ({
      accountId: m.accountId,
      upstreamModel: m.upstreamModel,
      ...(m.weight !== undefined ? { weightText: String(m.weight) } : {}),
      ...(m.rpmLimit !== undefined ? { rpmLimitText: String(m.rpmLimit) } : {}),
      ...(m.tpmLimit !== undefined ? { tpmLimitText: String(m.tpmLimit) } : {}),
      ...(m.maxConcurrency !== undefined ? { maxConcurrencyText: String(m.maxConcurrency) } : {}),
      ...(m.capabilities?.vision !== undefined ? { vision: m.capabilities.vision } : {}),
      ...(m.capabilities?.maxContextTokens !== undefined
        ? { maxContextTokensText: String(m.capabilities.maxContextTokens) }
        : {}),
    })),
  };
}

export function addGroupMember( // 添加一条备选成员（优先选取尚未出现且未禁用的账号及其首个声明模型）
  members: readonly GroupMemberDraft[],
  accounts: readonly AccountView[],
): GroupMemberDraft[] {
  if (accounts.length === 0) {
    return [...members, { accountId: "", upstreamModel: "" }]; // 无账号时仍保留空行提示用户先添加账号
  }
  const usedIds = new Set(members.map((m) => m.accountId));
  const preferred =
    accounts.find((a) => !a.disabled && !usedIds.has(a.accountId)) ??
    accounts.find((a) => !a.disabled) ??
    accounts[0]!; // 优先未用且未禁用账号，再回退首个账号
  return [
    ...members,
    {
      accountId: preferred.accountId,
      upstreamModel: preferred.models[0] ?? "", // 默认预填该账号首个声明模型，无声明时留空手填
    },
  ];
}

export function removeGroupMember( // 移除指定下标成员（纯函数不可变更新）
  members: readonly GroupMemberDraft[],
  index: number,
): GroupMemberDraft[] {
  return members.filter((_, idx) => idx !== index);
}

export function moveGroupMember( // 上移或下移指定成员调整 Failover 优先级顺序
  members: readonly GroupMemberDraft[],
  index: number,
  direction: "up" | "down",
): GroupMemberDraft[] {
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || index >= members.length || targetIndex < 0 || targetIndex >= members.length) {
    return [...members]; // 越界移动保持幂等不变
  }
  const next = [...members];
  const current = next[index]!;
  next[index] = next[targetIndex]!;
  next[targetIndex] = current;
  return next;
}

export function updateGroupMemberAccount( // 切换成员账号时联动更新上游模型默认值
  members: readonly GroupMemberDraft[],
  index: number,
  nextAccountId: string,
  accountsById: ReadonlyMap<string, AccountView>,
): GroupMemberDraft[] {
  const targetAcct = accountsById.get(nextAccountId);
  return members.map((item, idx) => {
    if (idx !== index) return item;
    const declaredModels = targetAcct?.models ?? [];
    const nextModel =
      declaredModels.length > 0
        ? declaredModels.includes(item.upstreamModel)
          ? item.upstreamModel
          : declaredModels[0]!
        : item.upstreamModel; // 若新账号声明了模型且原模型不在其中，自动切换为新账号首个模型
    return { ...item, accountId: nextAccountId, upstreamModel: nextModel };
  });
}

export function updateGroupMemberModel( // 更新成员上游模型输入或下拉选中值
  members: readonly GroupMemberDraft[],
  index: number,
  upstreamModel: string,
): GroupMemberDraft[] {
  return members.map((item, idx) => (idx === index ? { ...item, upstreamModel } : item));
}

export function updateGroupMemberAdvanced( // 更新单个成员的高级权重、限流与能力字段（纯函数不可变更新）
  members: readonly GroupMemberDraft[],
  index: number,
  patch: Partial<
    Pick<
      GroupMemberDraft,
      "weightText" | "rpmLimitText" | "tpmLimitText" | "maxConcurrencyText" | "vision" | "maxContextTokensText"
    >
  >,
): GroupMemberDraft[] {
  return members.map((item, idx) => {
    if (idx !== index) return item;
    const next: GroupMemberDraft = { ...item, ...patch };
    return next;
  });
}

export function addModelRewriteRule( // 新增一条空白模型改写规则行
  rules: readonly ModelRewriteRuleDraft[] = [],
): ModelRewriteRuleDraft[] {
  return [...rules, { pattern: "", replacement: "" }];
}

export function updateModelRewriteRule( // 更新指定下标的模型改写规则字段
  rules: readonly ModelRewriteRuleDraft[] = [],
  index: number,
  patch: Partial<ModelRewriteRuleDraft>,
): ModelRewriteRuleDraft[] {
  return rules.map((item, idx) => (idx === index ? { ...item, ...patch } : item));
}

export function removeModelRewriteRule( // 删除指定下标的模型改写规则行
  rules: readonly ModelRewriteRuleDraft[] = [],
  index: number,
): ModelRewriteRuleDraft[] {
  return rules.filter((_, idx) => idx !== index);
}

export function getRoutingStrategyLabel(strategy: RoutingStrategy | undefined): string { // 路由策略中文名称映射
  switch (strategy) {
    case "weighted":
      return "加权分流";
    case "round_robin":
      return "轮询";
    case "lowest_latency":
      return "最低延迟";
    default:
      return "顺序优先";
  }
}

export function summarizeMemberAdvancedConfig(member: GroupMemberDraft): string | null { // 为折叠态成员高级区生成精简中文摘要
  const parts: string[] = [];
  if (member.weightText?.trim()) parts.push(`权重 ${member.weightText.trim()}`);
  if (member.rpmLimitText?.trim()) parts.push(`RPM ${member.rpmLimitText.trim()}`);
  if (member.tpmLimitText?.trim()) parts.push(`TPM ${member.tpmLimitText.trim()}`);
  if (member.maxConcurrencyText?.trim()) parts.push(`并发 ${member.maxConcurrencyText.trim()}`);
  if (member.vision === false) parts.push("不支持视觉");
  if (member.maxContextTokensText?.trim()) parts.push(`上下文 ${member.maxContextTokensText.trim()}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function summarizeGroupAdvancedConfig(draft: RouteGroupDraft): string | null { // 为折叠态组级高级区生成精简中文摘要
  const parts: string[] = [];
  if (draft.strategy && draft.strategy !== "priority") {
    parts.push(getRoutingStrategyLabel(draft.strategy));
  }
  if (draft.maxAttemptsText?.trim()) {
    parts.push(`最多尝试 ${draft.maxAttemptsText.trim()} 次`);
  }
  const ruleCount = draft.modelRewriteRules?.length ?? 0;
  if (ruleCount > 0) {
    parts.push(`改写规则 ${ruleCount} 条`);
  }
  const policy = draft.outboundPolicy;
  if (policy) {
    if (policy.redactionMode === "redact") parts.push("出站脱敏");
    else if (policy.redactionMode === "block") parts.push("出站拦截");
    const customCount = policy.customPatternsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0).length;
    if (customCount > 0) parts.push(`自定义正则 ${customCount} 条`);
    if (
      policy.systemPromptPrefix.length > 0 ||
      policy.systemPromptSuffix.length > 0 ||
      policy.defaultTemperatureText.trim().length > 0 ||
      policy.defaultReasoningEffort !== ""
    ) {
      parts.push("参数覆写");
    }
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function parseOptionalPositiveSafeInt( // 解析可选正安全整数（留空返回 undefined，非法返回错误）
  raw: string | undefined,
  fieldLabel: string,
): { ok: true; value: number | undefined } | { ok: false; message: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, message: `${fieldLabel}必须为正整数。` };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { ok: false, message: `${fieldLabel}必须为正安全整数。` };
  }
  return { ok: true, value: num };
}

function parseOptionalIntRange( // 解析可选范围整数（留空返回 undefined，越界/小数返回错误）
  raw: string | undefined,
  min: number,
  max: number,
  fieldLabel: string,
): { ok: true; value: number | undefined } | { ok: false; message: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, message: `${fieldLabel}必须为 ${min}–${max} 之间的整数。` };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return { ok: false, message: `${fieldLabel}必须在 ${min}–${max} 之间。` };
  }
  return { ok: true, value: num };
}

export function validateAndBuildGroupPayload(draft: RouteGroupDraft): BuildGroupPayloadResult { // 校验路由组基础与高级表单，构造严格对齐 providers/rpc.ts 的载荷（保真未触碰字段并支持显式清除）
  const name = draft.name.trim();
  const modelAlias = draft.modelAlias.trim();
  if (!name) {
    return { ok: false, message: "请填写路由组名称（如 normal）。" }; // 组名必填拦截
  }
  if (!modelAlias) {
    return { ok: false, message: "请填写对外模型别名（如 group/normal）。" }; // 别名必填拦截
  }
  if (draft.members.length === 0) {
    return { ok: false, message: "路由组至少需要 1 个有效成员，拒绝保存空成员组。" }; // 阻止空成员提交（对齐 EMPTY_GROUP_MEMBERS）
  }

  const normalizedMembers: RoutingGroupMemberPayload[] = [];
  for (let i = 0; i < draft.members.length; i += 1) {
    const member = draft.members[i]!;
    const memberPrefix = `第 ${i + 1} 位备选成员`;
    const accountId = member.accountId.trim();
    const upstreamModel = member.upstreamModel.trim();
    if (!accountId) {
      return { ok: false, message: `${memberPrefix}尚未选择上游账号。` }; // 拦截未选账号行
    }
    if (!upstreamModel) {
      return { ok: false, message: `${memberPrefix}尚未填写上游模型 ID。` }; // 拦截空模型行
    }

    const weightRes = parseOptionalIntRange(member.weightText, 1, 100, `${memberPrefix}的权重`);
    if (!weightRes.ok) return weightRes;
    const rpmRes = parseOptionalPositiveSafeInt(member.rpmLimitText, `${memberPrefix}的 RPM 限流`);
    if (!rpmRes.ok) return rpmRes;
    const tpmRes = parseOptionalPositiveSafeInt(member.tpmLimitText, `${memberPrefix}的 TPM 限流`);
    if (!tpmRes.ok) return tpmRes;
    const concRes = parseOptionalPositiveSafeInt(member.maxConcurrencyText, `${memberPrefix}的最大并发数`);
    if (!concRes.ok) return concRes;
    const ctxRes = parseOptionalPositiveSafeInt(member.maxContextTokensText, `${memberPrefix}的最大上下文 Token`);
    if (!ctxRes.ok) return ctxRes;

    const capabilities =
      member.vision !== undefined || ctxRes.value !== undefined
        ? {
            ...(member.vision !== undefined ? { vision: member.vision } : {}),
            ...(ctxRes.value !== undefined ? { maxContextTokens: ctxRes.value } : {}),
          }
        : undefined;

    normalizedMembers.push({
      accountId,
      upstreamModel,
      ...(weightRes.value !== undefined ? { weight: weightRes.value } : {}),
      ...(rpmRes.value !== undefined ? { rpmLimit: rpmRes.value } : {}),
      ...(tpmRes.value !== undefined ? { tpmLimit: tpmRes.value } : {}),
      ...(concRes.value !== undefined ? { maxConcurrency: concRes.value } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
    });
  }

  const baseline = draft._baseline;

  // 1) 路由策略：非默认或编辑态曾配置过时显式提交，避免服务端保留旧策略
  const strategyPayload: RoutingStrategy | undefined =
    draft.strategy !== undefined && (draft.strategy !== "priority" || baseline?.hadStrategy)
      ? draft.strategy
      : undefined;

  // 2) 最大尝试次数：留空且编辑态曾配置过时显式回落为默认 2（服务端省略 maxAttempts 会保留旧值）
  let maxAttemptsPayload: number | undefined;
  if (draft.maxAttemptsText !== undefined) {
    const maxAttemptsRes = parseOptionalIntRange(draft.maxAttemptsText, 1, 10, "最大尝试次数");
    if (!maxAttemptsRes.ok) return maxAttemptsRes;
    if (maxAttemptsRes.value !== undefined) {
      maxAttemptsPayload = maxAttemptsRes.value;
    } else if (baseline?.hadMaxAttempts) {
      maxAttemptsPayload = DEFAULT_ROUTE_GROUP_MAX_ATTEMPTS;
    }
  }

  // 3) 模型名改写规则：非空逐条校验；编辑态全部清空时显式提交 [] 触发服务端清除
  let rewriteRulesPayload: ModelRewriteRule[] | undefined;
  if (draft.modelRewriteRules !== undefined) {
    if (draft.modelRewriteRules.length > MAX_ROUTE_GROUP_REWRITE_RULES) {
      return { ok: false, message: `模型改写规则最多支持 ${MAX_ROUTE_GROUP_REWRITE_RULES} 条。` };
    }
    const rules: ModelRewriteRule[] = [];
    for (let i = 0; i < draft.modelRewriteRules.length; i += 1) {
      const rule = draft.modelRewriteRules[i]!;
      const pattern = rule.pattern.trim();
      if (!pattern) {
        return { ok: false, message: `第 ${i + 1} 条模型改写规则缺少匹配正则，请补充或删除该行。` };
      }
      if (pattern.length > MAX_ROUTE_GROUP_PATTERN_LENGTH) {
        return { ok: false, message: `第 ${i + 1} 条模型改写规则正则长度不能超过 ${MAX_ROUTE_GROUP_PATTERN_LENGTH} 字符。` };
      }
      if (rule.replacement.length > MAX_ROUTE_GROUP_PATTERN_LENGTH) {
        return { ok: false, message: `第 ${i + 1} 条模型改写规则替换目标长度不能超过 ${MAX_ROUTE_GROUP_PATTERN_LENGTH} 字符。` };
      }
      rules.push({ pattern, replacement: rule.replacement });
    }
    if (rules.length > 0) {
      rewriteRulesPayload = rules;
    } else if (baseline?.hadModelRewriteRules) {
      rewriteRulesPayload = [];
    }
  }

  // 4) 出站脱敏与参数覆写：全空/默认且编辑态曾配置过时显式提交 {} 触发服务端清除
  let outboundPolicyPayload: OutboundPolicyPayload | undefined;
  if (draft.outboundPolicy !== undefined) {
    const policy = draft.outboundPolicy;
    const customPatterns = policy.customPatternsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (customPatterns.length > MAX_ROUTE_GROUP_CUSTOM_PATTERNS) {
      return { ok: false, message: `自定义脱敏正则最多支持 ${MAX_ROUTE_GROUP_CUSTOM_PATTERNS} 条。` };
    }
    for (let i = 0; i < customPatterns.length; i += 1) {
      if (customPatterns[i]!.length > MAX_ROUTE_GROUP_PATTERN_LENGTH) {
        return { ok: false, message: `第 ${i + 1} 条自定义脱敏正则长度不能超过 ${MAX_ROUTE_GROUP_PATTERN_LENGTH} 字符。` };
      }
    }
    if (policy.systemPromptPrefix.length > MAX_ROUTE_GROUP_PROMPT_AFFIX_LENGTH) {
      return { ok: false, message: `系统提示词前缀长度不能超过 ${MAX_ROUTE_GROUP_PROMPT_AFFIX_LENGTH} 字符。` };
    }
    if (policy.systemPromptSuffix.length > MAX_ROUTE_GROUP_PROMPT_AFFIX_LENGTH) {
      return { ok: false, message: `系统提示词后缀长度不能超过 ${MAX_ROUTE_GROUP_PROMPT_AFFIX_LENGTH} 字符。` };
    }

    let parsedTemperature: number | undefined;
    const tempTrimmed = policy.defaultTemperatureText.trim();
    if (tempTrimmed.length > 0) {
      const tempNum = Number(tempTrimmed);
      if (!Number.isFinite(tempNum) || tempNum < 0 || tempNum > 2) {
        return { ok: false, message: "默认温度必须为 0–2 之间的有效数字。" };
      }
      parsedTemperature = tempNum;
    }

    const builtPolicy: OutboundPolicyPayload = {
      ...(policy.redactionMode !== "off" ? { redactionMode: policy.redactionMode } : {}),
      ...(customPatterns.length > 0 ? { customPatterns } : {}),
      ...(policy.systemPromptPrefix.length > 0 ? { systemPromptPrefix: policy.systemPromptPrefix } : {}),
      ...(policy.systemPromptSuffix.length > 0 ? { systemPromptSuffix: policy.systemPromptSuffix } : {}),
      ...(parsedTemperature !== undefined ? { defaultTemperature: parsedTemperature } : {}),
      ...(policy.defaultReasoningEffort !== "" ? { defaultReasoningEffort: policy.defaultReasoningEffort } : {}),
    };

    if (Object.keys(builtPolicy).length > 0) {
      outboundPolicyPayload = builtPolicy;
    } else if (baseline?.hadOutboundPolicy) {
      outboundPolicyPayload = {};
    }
  }

  return {
    ok: true,
    payload: {
      ...(draft.groupId ? { groupId: draft.groupId } : {}), // 编辑态必传 groupId 原地更新
      name,
      modelAlias,
      disabled: Boolean(draft.disabled), // 显式传递启停开关状态
      ...(strategyPayload !== undefined ? { strategy: strategyPayload } : {}),
      ...(maxAttemptsPayload !== undefined ? { maxAttempts: maxAttemptsPayload } : {}),
      ...(rewriteRulesPayload !== undefined ? { modelRewriteRules: rewriteRulesPayload } : {}),
      ...(outboundPolicyPayload !== undefined ? { outboundPolicy: outboundPolicyPayload } : {}),
      members: normalizedMembers,
    },
  };
}
