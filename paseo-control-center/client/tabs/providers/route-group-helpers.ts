import type { RoutingGroupViewSchema, UpstreamAccountViewSchema } from "../../../shared/rpc"; // 引入脱敏账号与路由组只读视图类型
import type { FieldValidator } from "../../shell/FormField"; // 引入统一表单域失焦校验器类型
import {
  addGroupMember,
  createDefaultOutboundPolicyDraft,
  extractDomainLabel,
  moveGroupMember,
  removeGroupMember,
  updateGroupMemberAccount,
  updateGroupMemberAdvanced,
  updateGroupMemberModel,
  type GroupMemberDraft,
  type RouteGroupDraft,
} from "./providers-helpers"; // 复用既有成员编排、高级字段更新与域名提取纯函数

// 改动原因：P2a+P2-B 融合路由组弹窗纯辅助模块（同名模型一键聚合、常用别名预设、单调稳定 rowKey 编排且全量保真成员级/组级高级路由与出站保护字段、重复成员与别名碰撞检测、可搜索账号下拉、干跑预览入参与全字段脏态判定）；影响范围：client/tabs/providers/

type AccountView = typeof UpstreamAccountViewSchema["_output"];
type RoutingGroupView = typeof RoutingGroupViewSchema["_output"];

export interface RouteGroupAliasPreset { // 常用路由组档位别名快捷模板
  readonly slug: string;
  readonly alias: string;
  readonly name: string;
  readonly label: string;
}

export const ROUTE_GROUP_ALIAS_PRESETS: readonly RouteGroupAliasPreset[] = [
  { slug: "coding", alias: "group/coding", name: "coding", label: "编码主力 (group/coding)" },
  { slug: "fast", alias: "group/fast", name: "fast", label: "极速响应 (group/fast)" },
  { slug: "reasoning", alias: "group/reasoning", name: "reasoning", label: "深度推理 (group/reasoning)" },
];

export interface SameModelRouteCandidate { // 2+ 未禁用账号共有同名模型的快捷聚合候选
  readonly modelId: string;
  readonly suggestedName: string;
  readonly suggestedAlias: string;
  readonly members: readonly GroupMemberDraft[];
  readonly accountLabels: readonly string[];
}

export interface KeyedGroupMemberDraft extends GroupMemberDraft { // 带单调递增稳定 rowKey 的成员草稿（避免重排/删行丢失输入焦点，同时保真权重/限流/能力字段）
  readonly rowKey: string;
}

export interface DraftAliasCollisionResult { // 弹窗草稿级全局别名碰撞结果
  readonly hasCollision: boolean;
  readonly accountLabels: readonly string[];
  readonly groupNames: readonly string[];
}

export interface PreviewGroupRpcInput { // 对齐 pcc.providers.preview_group 只读干跑入参
  readonly groupId?: string;
  readonly name?: string;
  readonly modelAlias?: string;
  readonly members: Array<{ accountId: string; upstreamModel: string }>;
}

let rowKeySeq = 0;

export function allocateGroupMemberRowKey(): string { // 分配单调递增且绝不复用的成员行唯一 key
  rowKeySeq += 1;
  return `rgm_${rowKeySeq}`;
}

export function attachStableRowKeys(members: readonly GroupMemberDraft[]): KeyedGroupMemberDraft[] { // 开窗或应用模板时为成员链批量赋予新稳定 rowKey，完整保留全部高级成员字段
  return members.map((m) => ({
    ...m,
    rowKey: allocateGroupMemberRowKey(),
  }));
}

export function stripMemberRowKeys(members: readonly KeyedGroupMemberDraft[]): GroupMemberDraft[] { // 剥离前端 rowKey，完整保留权重/限流/能力等标准成员草稿字段
  return members.map(({ rowKey: _rowKey, ...rest }) => rest);
}

export function addKeyedGroupMember(
  members: readonly KeyedGroupMemberDraft[],
  accounts: readonly AccountView[],
): KeyedGroupMemberDraft[] { // 新增成员并赋予新单调 rowKey，保留既有成员全部 rowKey 与高级字段
  const nextPlain = addGroupMember(stripMemberRowKeys(members), accounts);
  const added = nextPlain[nextPlain.length - 1] ?? { accountId: "", upstreamModel: "" };
  return [
    ...members,
    {
      ...added,
      rowKey: allocateGroupMemberRowKey(),
    },
  ];
}

export function moveKeyedGroupMember(
  members: readonly KeyedGroupMemberDraft[],
  index: number,
  direction: "up" | "down",
): KeyedGroupMemberDraft[] { // 上移/下移成员时连同 rowKey 与高级字段一起交换，保证焦点与组件实例稳定跟随
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || index >= members.length || targetIndex < 0 || targetIndex >= members.length) {
    return [...members];
  }
  const plainMoved = moveGroupMember(stripMemberRowKeys(members), index, direction);
  const next = [...members];
  const current = next[index]!;
  next[index] = { ...next[targetIndex]!, ...plainMoved[index]!, rowKey: next[targetIndex]!.rowKey };
  next[targetIndex] = { ...current, ...plainMoved[targetIndex]!, rowKey: current.rowKey };
  return next;
}

export function removeKeyedGroupMember(
  members: readonly KeyedGroupMemberDraft[],
  index: number,
): KeyedGroupMemberDraft[] { // 移除成员，其余行的 rowKey 严格保持不变
  if (index < 0 || index >= members.length) return [...members];
  // 校验与 removeGroupMember 长度语义一致
  void removeGroupMember;
  return members.filter((_, idx) => idx !== index);
}

export function updateKeyedGroupMemberAccount(
  members: readonly KeyedGroupMemberDraft[],
  index: number,
  nextAccountId: string,
  accountsById: ReadonlyMap<string, AccountView>,
): KeyedGroupMemberDraft[] { // 切换成员账号时保持 rowKey 与既有权重/限流/能力字段稳定并联动默认模型
  const updatedPlain = updateGroupMemberAccount(stripMemberRowKeys(members), index, nextAccountId, accountsById);
  return members.map((item, idx) =>
    idx === index
      ? {
          ...updatedPlain[idx]!,
          rowKey: item.rowKey,
        }
      : item,
  );
}

export function updateKeyedGroupMemberModel(
  members: readonly KeyedGroupMemberDraft[],
  index: number,
  upstreamModel: string,
): KeyedGroupMemberDraft[] { // 更新成员模型输入时保持 rowKey 与既有高级字段稳定
  const updatedPlain = updateGroupMemberModel(stripMemberRowKeys(members), index, upstreamModel);
  return members.map((item, idx) =>
    idx === index
      ? {
          ...updatedPlain[idx]!,
          rowKey: item.rowKey,
        }
      : item,
  );
}

export function updateKeyedGroupMemberAdvanced(
  members: readonly KeyedGroupMemberDraft[],
  index: number,
  patch: Partial<
    Pick<
      GroupMemberDraft,
      "weightText" | "rpmLimitText" | "tpmLimitText" | "maxConcurrencyText" | "vision" | "maxContextTokensText"
    >
  >,
): KeyedGroupMemberDraft[] { // 更新成员高级权重/限流/能力字段时保持 rowKey 稳定
  const updatedPlain = updateGroupMemberAdvanced(stripMemberRowKeys(members), index, patch);
  return members.map((item, idx) =>
    idx === index
      ? {
          ...updatedPlain[idx]!,
          rowKey: item.rowKey,
        }
      : item,
  );
}

function slugifyModelName(modelId: string): string { // 将上游模型名规范为简洁路由组名与别名后缀
  const base = modelId
    .trim()
    .toLowerCase()
    .replace(/^[^/]+\//, "") // 去除厂商前缀（如 anthropic/claude-sonnet-4 -> claude-sonnet-4）
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "pool";
}

function accountPriorityScore(acct: AccountView): number { // 同名模型聚合主备排序：就绪优先于冷却优先于缺凭据
  if (acct.needsCredentials) return 2;
  if (acct.state === "active") return 0;
  if (acct.state === "cooldown") return 1;
  return 3;
}

/**
 * 纯函数：找出被 >= 2 个未禁用账号共同声明的同名上游模型，
 * 按共有账号数降序、模型 ID 字典序升序返回，供「一键按同名模型聚合」胶囊使用。
 */
export function buildSameModelRouteCandidates(
  accounts: readonly AccountView[],
): SameModelRouteCandidate[] {
  const byModel = new Map<string, AccountView[]>();

  for (const acct of accounts) {
    if (acct.disabled) continue;
    const seenInAccount = new Set<string>();
    for (const rawModel of acct.models) {
      const modelId = rawModel.trim();
      if (!modelId || seenInAccount.has(modelId)) continue;
      seenInAccount.add(modelId);
      const list = byModel.get(modelId);
      if (list) {
        list.push(acct);
      } else {
        byModel.set(modelId, [acct]);
      }
    }
  }

  const candidates: SameModelRouteCandidate[] = [];
  for (const [modelId, matchedAccounts] of byModel.entries()) {
    if (matchedAccounts.length < 2) continue;
    const sortedAccounts = [...matchedAccounts].sort((a, b) => {
      const scoreDiff = accountPriorityScore(a) - accountPriorityScore(b);
      if (scoreDiff !== 0) return scoreDiff;
      return a.label.localeCompare(b.label);
    });
    const slug = slugifyModelName(modelId);
    candidates.push({
      modelId,
      suggestedName: `${slug}-pool`,
      suggestedAlias: `group/${slug}`,
      members: sortedAccounts.map((a) => ({ accountId: a.accountId, upstreamModel: modelId })),
      accountLabels: sortedAccounts.map((a) => a.label),
    });
  }

  candidates.sort((a, b) => {
    const countDiff = b.members.length - a.members.length;
    if (countDiff !== 0) return countDiff;
    return a.modelId.localeCompare(b.modelId);
  });

  return candidates;
}

export function findDuplicateGroupMemberIndices(
  members: readonly GroupMemberDraft[],
): number[] { // 检测重复的 (accountId, upstreamModel) 成员下标（返回所有重复项下标）
  const firstIndexByPair = new Map<string, number>();
  const duplicated = new Set<number>();

  for (let i = 0; i < members.length; i += 1) {
    const m = members[i]!;
    const acc = m.accountId.trim();
    const model = m.upstreamModel.trim();
    if (!acc || !model) continue;
    const pairKey = `${acc}\u0000${model}`;
    const first = firstIndexByPair.get(pairKey);
    if (first !== undefined) {
      duplicated.add(first);
      duplicated.add(i);
    } else {
      firstIndexByPair.set(pairKey, i);
    }
  }

  return Array.from(duplicated).sort((a, b) => a - b);
}

export function findDraftAliasCollisions(
  draft: Pick<RouteGroupDraft, "groupId" | "modelAlias">,
  accounts: readonly AccountView[],
  existingGroups: readonly RoutingGroupView[],
): DraftAliasCollisionResult { // 检测草稿别名是否与已启用账号声明模型或其他已有路由组别名碰撞
  const normalizedAlias = draft.modelAlias.trim();
  if (!normalizedAlias) {
    return { hasCollision: false, accountLabels: [], groupNames: [] };
  }
  const strippedAlias = normalizedAlias.startsWith("pcc/") ? normalizedAlias.slice(4) : normalizedAlias;

  const accountLabels: string[] = [];
  for (const acct of accounts) {
    if (acct.disabled) continue;
    if (acct.models.some((m) => m === normalizedAlias || m === strippedAlias)) {
      accountLabels.push(acct.label);
    }
  }

  const groupNames: string[] = [];
  for (const grp of existingGroups) {
    if (draft.groupId && grp.groupId === draft.groupId) continue;
    const grpAlias = grp.modelAlias.trim();
    const grpStripped = grpAlias.startsWith("pcc/") ? grpAlias.slice(4) : grpAlias;
    if (grpAlias === normalizedAlias || grpStripped === strippedAlias) {
      groupNames.push(grp.name);
    }
  }

  return {
    hasCollision: accountLabels.length > 0 || groupNames.length > 0,
    accountLabels,
    groupNames,
  };
}

export function filterAccountsForPicker(
  accounts: readonly AccountView[],
  rawQuery: string,
): AccountView[] { // 路由组成员账号选择器关键词搜索过滤
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [...accounts];
  return accounts.filter((acct) => {
    const domain = extractDomainLabel(acct.baseUrl).toLowerCase();
    const haystacks = [
      acct.label,
      acct.accountId,
      acct.protocol,
      acct.oauthProvider ?? "",
      domain,
      ...acct.models,
    ];
    return haystacks.some((h) => h.toLowerCase().includes(q));
  });
}

export function buildPreviewGroupInput(draft: RouteGroupDraft): PreviewGroupRpcInput { // 构造 pcc.providers.preview_group 合法入参（过滤未填完整行防 Zod 报错）
  const members = draft.members
    .map((m) => ({ accountId: m.accountId.trim(), upstreamModel: m.upstreamModel.trim() }))
    .filter((m) => m.accountId.length > 0 && m.upstreamModel.length > 0);
  const name = draft.name.trim();
  const modelAlias = draft.modelAlias.trim();
  return {
    ...(draft.groupId ? { groupId: draft.groupId } : {}),
    ...(name ? { name } : {}),
    ...(modelAlias ? { modelAlias } : {}),
    members,
  };
}

export function isRouteGroupDraftDirty(
  draft: RouteGroupDraft,
  initialDraft: RouteGroupDraft,
): boolean { // 比较路由组草稿与开窗基线是否产生未保存改动（覆盖基础与高级字段，忽略前端 rowKey）
  if (draft.name !== initialDraft.name) return true;
  if (draft.modelAlias !== initialDraft.modelAlias) return true;
  if (draft.disabled !== initialDraft.disabled) return true;
  if ((draft.strategy ?? "priority") !== (initialDraft.strategy ?? "priority")) return true;
  if ((draft.maxAttemptsText ?? "") !== (initialDraft.maxAttemptsText ?? "")) return true;

  const curRules = draft.modelRewriteRules ?? [];
  const initRules = initialDraft.modelRewriteRules ?? [];
  if (curRules.length !== initRules.length) return true;
  for (let i = 0; i < curRules.length; i += 1) {
    if (curRules[i]!.pattern !== initRules[i]!.pattern || curRules[i]!.replacement !== initRules[i]!.replacement) {
      return true;
    }
  }

  const curPolicy = draft.outboundPolicy ?? createDefaultOutboundPolicyDraft();
  const initPolicy = initialDraft.outboundPolicy ?? createDefaultOutboundPolicyDraft();
  if (
    curPolicy.redactionMode !== initPolicy.redactionMode ||
    curPolicy.customPatternsText !== initPolicy.customPatternsText ||
    curPolicy.systemPromptPrefix !== initPolicy.systemPromptPrefix ||
    curPolicy.systemPromptSuffix !== initPolicy.systemPromptSuffix ||
    curPolicy.defaultTemperatureText !== initPolicy.defaultTemperatureText ||
    curPolicy.defaultReasoningEffort !== initPolicy.defaultReasoningEffort
  ) {
    return true;
  }

  if (draft.members.length !== initialDraft.members.length) return true;
  for (let i = 0; i < draft.members.length; i += 1) {
    const cur = draft.members[i]!;
    const init = initialDraft.members[i]!;
    if (
      cur.accountId !== init.accountId ||
      cur.upstreamModel !== init.upstreamModel ||
      (cur.weightText ?? "") !== (init.weightText ?? "") ||
      (cur.rpmLimitText ?? "") !== (init.rpmLimitText ?? "") ||
      (cur.tpmLimitText ?? "") !== (init.tpmLimitText ?? "") ||
      (cur.maxConcurrencyText ?? "") !== (init.maxConcurrencyText ?? "") ||
      cur.vision !== init.vision ||
      (cur.maxContextTokensText ?? "") !== (init.maxContextTokensText ?? "")
    ) {
      return true;
    }
  }
  return false;
}

export function createGroupNameValidator(): FieldValidator<string> { // 路由组名称失焦校验器
  return (value) => {
    if (!value.trim()) {
      return { status: "error", message: "请填写路由组名称（如 normal 或 coding）。" };
    }
    return { status: "valid" };
  };
}

export function createGroupAliasValidator(): FieldValidator<string> { // 对外模型别名失焦校验器
  return (value) => {
    const trimmed = value.trim();
    if (!trimmed) {
      return { status: "error", message: "请填写对外模型别名（如 group/coding）。" };
    }
    if (/\s/.test(trimmed)) {
      return { status: "error", message: "模型别名不可包含空格。" };
    }
    return { status: "valid" };
  };
}

export function formatPreviewRoleLabel(index: number, total: number): string { // 为干跑链路中的候选顺位生成主用/备选/兜底标签
  if (index === 0) return `#1 主用`;
  if (index === total - 1 && total >= 3) return `#${index + 1} 兜底`;
  return `#${index + 1} 备选`;
}
